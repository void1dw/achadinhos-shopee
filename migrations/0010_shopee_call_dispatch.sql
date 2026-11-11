-- Registros anteriores não provam se houve envio e permanecem conservadores.
ALTER TABLE shopee_api_calls ADD COLUMN dispatch_state TEXT NOT NULL DEFAULT 'unknown'
	CHECK (dispatch_state IN ('unknown', 'reserved', 'sending'));
