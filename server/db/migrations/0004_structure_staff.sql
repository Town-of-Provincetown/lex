-- A personal account or a self-created team is not a Town staff grant.
ALTER TABLE users ADD COLUMN is_structure_staff boolean NOT NULL DEFAULT false;
