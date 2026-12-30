-- Lists a user's bookings, newest first. Expired holds are never listed.
CREATE INDEX bookings_user_idx ON bookings (user_id, created_at DESC) WHERE status <> 'expired';
