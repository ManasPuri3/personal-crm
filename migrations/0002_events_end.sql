-- A reschedule must keep the original duration, so remember each created event's end time.
ALTER TABLE events ADD COLUMN end_iso TEXT;
