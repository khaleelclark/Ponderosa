-- Exact owned mutation evidence is part of its existing Run exposure receipt.
ALTER TABLE memory_exposure_runs ADD COLUMN assistant_retirement_json TEXT;
