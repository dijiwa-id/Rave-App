-- #16: read model akun ditangguhkan (dari event iam.user.suspended/unsuspended) — aksi sensitif ditolak seketika.
CREATE TABLE IF NOT EXISTS suspended_users (
  user_id      uuid PRIMARY KEY,
  suspended_at timestamptz NOT NULL DEFAULT now()
);
