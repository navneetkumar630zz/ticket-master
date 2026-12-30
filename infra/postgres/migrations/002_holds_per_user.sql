-- Used to count how many tickets a user is holding.
CREATE INDEX bookings_pending_user_idx ON bookings (user_id) WHERE status = 'pending';
