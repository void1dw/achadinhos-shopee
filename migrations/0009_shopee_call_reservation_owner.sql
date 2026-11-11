-- Identifica o controle que reservou cada chamada; registros antigos permanecem intactos.
ALTER TABLE shopee_api_calls ADD COLUMN reservation_owner TEXT;

-- Limpa registros presos em estado 'pending' de controles antigos (sem reservation_owner).
-- Estes eram pré-existentes e nunca podem ser liquidados corretamente, então são marcados como abandonados.
UPDATE shopee_api_calls SET outcome = 'abandoned', settled_at = datetime('now')
WHERE outcome = 'pending' AND reservation_owner IS NULL;
