-- Estoque de Chapas — histórico de movimentações (events) só de inclusão (Fase 5).
-- O app nunca altera nem apaga movimentações; com estes gatilhos, nem um defeito do app nem alguém com o
-- usuário do app consegue alterá-las ou apagá-las. Vale para qualquer papel; só o dono do esquema (o
-- usuário das migrações, estoque_chapas_owner) pode desligar os gatilhos, de propósito e registrado.
-- Não muda nenhuma coluna nem os dados: a leitura da API continua idêntica.

CREATE FUNCTION estoque_chapas_historico_imutavel() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'O histórico de movimentações não pode ser alterado nem apagado (%).', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER events_somente_inclusao BEFORE UPDATE OR DELETE ON events
  FOR EACH ROW EXECUTE FUNCTION estoque_chapas_historico_imutavel();
CREATE TRIGGER events_sem_truncate BEFORE TRUNCATE ON events
  FOR EACH STATEMENT EXECUTE FUNCTION estoque_chapas_historico_imutavel();
