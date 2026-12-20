CREATE TABLE IF NOT EXISTS nibloft_native_feedback_receipts (
  id uuid PRIMARY KEY,
  subject text NOT NULL,
  operation text NOT NULL CHECK (operation IN ('feature', 'comment', 'ticket')),
  resource_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
