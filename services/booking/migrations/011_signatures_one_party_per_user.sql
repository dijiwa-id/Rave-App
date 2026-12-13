-- #76: satu akun hanya boleh mewakili satu pihak dalam satu kontrak. Aturan ini sudah dicek di aplikasi
-- (contract-sign.ts resolveTurn, jalur lama /sign); indeks unik menjadikannya jaring pengaman di DB.
-- Tanda tangan adalah bukti hukum: baris ganda TIDAK dihapus otomatis. Bila ada, migrasi gagal dengan pesan jelas
-- agar operator meninjau kontrak tersebut lebih dulu.
DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n FROM (
    SELECT 1 FROM signatures GROUP BY contract_id, signer_user_id HAVING count(*) > 1
  ) d;
  IF n > 0 THEN
    RAISE EXCEPTION 'booking 011: % kontrak punya satu akun yang menandatangani sebagai lebih dari satu pihak. Tinjau manual: SELECT contract_id, signer_user_id, array_agg(party) FROM booking.signatures GROUP BY 1,2 HAVING count(*) > 1', n;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS signatures_contract_signer_uniq ON signatures (contract_id, signer_user_id);
