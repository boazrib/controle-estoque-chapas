// Leitura do token do Windows repassado pelo IIS (ASP.NET Core Module, forwardWindowsAuthToken="true").
// O IIS autentica o usuário (Kerberos/NTLM) e DUPLICA o token dele para dentro deste processo; o cabeçalho
// MS-ASPNETCORE-WINAUTHTOKEN traz só o número do handle. Nome, SID e grupos saem do próprio Windows
// (GetTokenInformation/LookupAccountSidW), nunca de texto enviado pelo navegador.
// Cada handle recebido precisa ser fechado uma vez (CloseHandle), senão o processo vaza handles.
import koffi from 'koffi';

const k32 = koffi.load('kernel32.dll'), adv = koffi.load('advapi32.dll');
const CloseHandle = k32.func('int __stdcall CloseHandle(uintptr_t h)');
const GetLastError = k32.func('uint32_t __stdcall GetLastError()');
const GetCurrentProcess = k32.func('uintptr_t __stdcall GetCurrentProcess()');
const OpenProcessToken = adv.func('int __stdcall OpenProcessToken(uintptr_t p, uint32_t acc, _Out_ uintptr_t *h)');
const GetTokenInformation = adv.func('int __stdcall GetTokenInformation(uintptr_t h, int cls, void *buf, uint32_t len, _Out_ uint32_t *ret)');
const IsValidSid = adv.func('int __stdcall IsValidSid(void *sid)');
const GetLengthSid = adv.func('uint32_t __stdcall GetLengthSid(void *sid)');
const LookupAccountSidW = adv.func('int __stdcall LookupAccountSidW(const char16_t *sys, void *sid, _Out_ uint16_t *name, _Inout_ uint32_t *cn, _Out_ uint16_t *dom, _Inout_ uint32_t *cd, _Out_ int *use)');

const TOKEN_QUERY = 0x0008, TokenUser = 1, TokenGroups = 2;
const SE_GROUP_ENABLED = 0x4, SE_GROUP_USE_FOR_DENY_ONLY = 0x10, SE_GROUP_LOGON_ID = 0xC0000000;
const SID_TYPE_USER = 1;
const PTR = koffi.sizeof('void *'), ENTRADA = PTR * 2; // SID_AND_ATTRIBUTES {PSID; DWORD} com alinhamento

export class TokenInvalido extends Error {}

// Texto S-1-5-21-... a partir dos bytes do SID (formato documentado da estrutura SID).
function sidTexto(sidPtr) {
  if (!IsValidSid(sidPtr)) throw new TokenInvalido('SID inválido no token.');
  const b = koffi.decode(sidPtr, 'uint8_t', GetLengthSid(sidPtr));
  let autoridade = 0; for (let i = 2; i < 8; i++) autoridade = autoridade * 256 + b[i];
  const partes = ['S', b[0], autoridade];
  for (let i = 0; i < b[1]; i++) partes.push((b[8 + i * 4] | b[9 + i * 4] << 8 | b[10 + i * 4] << 16 | b[11 + i * 4] << 24) >>> 0);
  return partes.join('-');
}

// Nome da conta pelo SID, com cache (a consulta ao controlador de domínio pode ser lenta).
const cacheNomes = new Map(), VALIDADE_CACHE_MS = 10 * 60 * 1000;
function nomeDaConta(sidPtr, sid) {
  const c = cacheNomes.get(sid);
  if (c && c.ate > Date.now()) return c;
  const nome = new Uint16Array(257), dom = new Uint16Array(257), cn = [256], cd = [256], uso = [0];
  let r = {nome: null, tipo: 0, ate: Date.now() + 60_000}; // SID sem nome (conta apagada, DC fora): tenta de novo em 1 min
  if (LookupAccountSidW(null, sidPtr, nome, cn, dom, cd, uso)) {
    const n = String.fromCharCode(...nome.subarray(0, cn[0])), d = String.fromCharCode(...dom.subarray(0, cd[0]));
    r = {nome: d ? d + '\\' + n : n, dominio: d, conta: n, tipo: uso[0], ate: Date.now() + VALIDADE_CACHE_MS};
  }
  if (cacheNomes.size > 5000) cacheNomes.clear();
  cacheNomes.set(sid, r);
  return r;
}

function informacao(handle, classe) {
  const tam = [0];
  GetTokenInformation(handle, classe, null, 0, tam);
  if (!tam[0] || tam[0] > 1 << 20) throw new TokenInvalido(`Handle não é um token do Windows (erro ${GetLastError()}).`);
  const buf = koffi.alloc('uint8_t', tam[0]);
  if (!GetTokenInformation(handle, classe, buf, tam[0], tam)) { const e = GetLastError(); koffi.free(buf); throw new TokenInvalido(`GetTokenInformation falhou (erro ${e}).`); }
  return buf;
}

// Lê usuário e grupos do token. NÃO fecha o handle (quem chama fecha, em finally).
export function lerToken(handle) {
  const u = informacao(handle, TokenUser);
  let sid, conta;
  try { const p = koffi.decode(u, 'void *'); sid = sidTexto(p); conta = nomeDaConta(p, sid); } finally { koffi.free(u); }
  const g = informacao(handle, TokenGroups), grupos = [];
  try {
    const n = koffi.decode(g, 'uint32_t');
    for (let i = 0; i < n; i++) {
      const p = koffi.decode(g, PTR + i * ENTRADA, 'void *'), atrib = koffi.decode(g, PTR + i * ENTRADA + PTR, 'uint32_t');
      // Só grupos ativos; ignora "somente negação" e o SID da sessão de logon.
      if (!(atrib & SE_GROUP_ENABLED) || (atrib & SE_GROUP_USE_FOR_DENY_ONLY) || ((atrib & SE_GROUP_LOGON_ID) >>> 0) === SE_GROUP_LOGON_ID) continue;
      const s = sidTexto(p);
      grupos.push({sid: s, nome: nomeDaConta(p, s).nome});
    }
  } finally { koffi.free(g); }
  return {sid, login: conta.nome, dominio: conta.dominio ?? null, conta: conta.conta ?? null, contaDeUsuario: conta.tipo === SID_TYPE_USER, grupos};
}

export function fecharHandle(handle) { return CloseHandle(handle) !== 0; }

// Só consulta (não cria nada): SID e tipo de uma conta, grupo ou domínio pelo nome. Usado na conferência da
// configuração. Tipos: 1 usuário, 2 grupo do domínio, 3 domínio (ou o próprio computador), 4 grupo local, 5 grupo conhecido.
const LookupAccountNameW = adv.func('int __stdcall LookupAccountNameW(const char16_t *sys, const char16_t *nome, void *sid, _Inout_ uint32_t *cbSid, _Out_ uint16_t *dom, _Inout_ uint32_t *cd, _Out_ int *uso)');
export const TIPOS_DE_CONTA = {1: 'usuário', 2: 'grupo do domínio', 3: 'domínio/computador', 4: 'grupo local', 5: 'grupo conhecido', 6: 'conta apagada', 7: 'inválido', 8: 'desconhecido', 9: 'computador'};
export function procurarConta(nome) {
  const cb = [0], cd = [0], uso = [0];
  LookupAccountNameW(null, nome, null, cb, null, cd, uso);
  if (!cb[0] || cb[0] > 68) return null; // nome inexistente (o SID tem no máximo 68 bytes)
  const sid = koffi.alloc('uint8_t', cb[0]), dom = new Uint16Array(cd[0] + 1);
  try {
    if (!LookupAccountNameW(null, nome, sid, cb, dom, cd, uso)) return null;
    return {sid: sidTexto(sid), dominio: String.fromCharCode(...dom.subarray(0, cd[0])), tipo: uso[0], descricao: TIPOS_DE_CONTA[uso[0]] ?? String(uso[0])};
  } finally { koffi.free(sid); }
}

// SID da conta que roda este processo (o usuário do pool do IIS): nunca pode ser aceito como usuário do app.
export function sidDoProcesso() {
  const h = [0];
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, h)) throw new Error(`OpenProcessToken falhou (erro ${GetLastError()}).`);
  try { return lerToken(h[0]).sid; } finally { CloseHandle(h[0]); }
}
