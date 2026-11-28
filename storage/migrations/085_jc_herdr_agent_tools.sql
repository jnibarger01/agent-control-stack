-- Add the Herdr Core agent orchestration tools to the durable Jace Commander
-- tool allowlist. Both tools are capability-only and require approval in strict
-- mode because they deliver input to and start live agent terminals.
INSERT OR IGNORE INTO jace_commander_tools (tool_name, added_in_migration) VALUES
  ('herdr_prompt', 85),
  ('herdr_orchestrate', 85);
