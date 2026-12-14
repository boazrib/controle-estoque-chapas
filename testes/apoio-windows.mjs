// Apoio aos testes da autenticação IIS/Windows. SOMENTE TESTE: simula o que o ASP.NET Core Module faz
// (duplicar o token do usuário para dentro do processo do app) usando o token da própria sessão de quem
// roda o teste — sem senha, sem conta corporativa e sem alterar nada no Windows.
import koffi from 'koffi';

const k32 = koffi.load('kernel32.dll'), adv = koffi.load('advapi32.dll');
const GetCurrentProcess = k32.func('uintptr_t __stdcall GetCurrentProcess()');
const CloseHandle = k32.func('int __stdcall CloseHandle(uintptr_t h)');
const GetLastError = k32.func('uint32_t __stdcall GetLastError()');
const OpenProcess = k32.func('uintptr_t __stdcall OpenProcess(uint32_t acc, int herdar, uint32_t pid)');
const DuplicateHandle = k32.func('int __stdcall DuplicateHandle(uintptr_t po, uintptr_t h, uintptr_t pd, _Out_ uintptr_t *out, uint32_t acc, int herdar, uint32_t op)');
const GetProcessHandleCount = k32.func('int __stdcall GetProcessHandleCount(uintptr_t p, _Out_ uint32_t *n)');
const CreateEventW = k32.func('uintptr_t __stdcall CreateEventW(void *sa, int manual, int inicial, const char16_t *nome)');
const OpenProcessToken = adv.func('int __stdcall OpenProcessToken(uintptr_t p, uint32_t acc, _Out_ uintptr_t *h)');

const TOKEN_QUERY = 0x8, TOKEN_DUPLICATE = 0x2, PROCESS_DUP_HANDLE = 0x40, PROCESS_QUERY_LIMITED = 0x1000;
const DUPLICATE_CLOSE_SOURCE = 1, DUPLICATE_SAME_ACCESS = 2;
const eu = GetCurrentProcess();
const erro = (o) => { throw new Error(`${o} falhou (erro ${GetLastError()})`); };

export function tokenProprio() { const h = [0]; if (!OpenProcessToken(eu, TOKEN_QUERY | TOKEN_DUPLICATE, h)) erro('OpenProcessToken'); return h[0]; }
export function eventoProprio() { const h = CreateEventW(null, 1, 0, null); if (!h) erro('CreateEventW'); return h; }
export const fechar = h => CloseHandle(h) !== 0;
export function abrirProcesso(pid) { const p = OpenProcess(PROCESS_DUP_HANDLE | PROCESS_QUERY_LIMITED, 0, pid); if (!p) erro('OpenProcess'); return p; }
// Como o ASP.NET Core Module: duplica um handle deste processo para dentro do processo de destino.
export function duplicarPara(proc, h) { const out = [0]; if (!DuplicateHandle(eu, h, proc, out, 0, 0, DUPLICATE_SAME_ACCESS)) erro('DuplicateHandle'); return out[0]; }
// O handle ainda existe no processo de destino? (tenta copiá-lo de volta)
export function abertoEm(proc, h) { const out = [0]; if (!DuplicateHandle(proc, h, eu, out, 0, 0, DUPLICATE_SAME_ACCESS)) return false; CloseHandle(out[0]); return true; }
// O número do handle no destino ainda aponta para um TOKEN (com este SID)? Depois de fechado, o Windows pode
// reaproveitar o mesmo número para outro objeto (ex.: um socket), por isso não basta "abertoEm".
export function aindaETokenEm(proc, h, lerToken, sid) {
  const out = [0];
  if (!DuplicateHandle(proc, h, eu, out, 0, 0, DUPLICATE_SAME_ACCESS)) return false;
  try { return lerToken(out[0]).sid === sid; } catch { return false; } finally { CloseHandle(out[0]); }
}
export function fecharEm(proc, h) { return DuplicateHandle(proc, h, 0, [0], 0, 0, DUPLICATE_CLOSE_SOURCE) !== 0; }
export function contarHandles(proc) { const n = [0]; if (!GetProcessHandleCount(proc, n)) erro('GetProcessHandleCount'); return n[0]; }
export const hex = h => h.toString(16);
