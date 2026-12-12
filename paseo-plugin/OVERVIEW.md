# Pi Orchestrator Mode

Adds an Execution select control to Paseo composers when the selected agent is using a Pi Orchestrator model. The control persists Auto, Sequential, or Parallel in agent metadata without changing the selected virtual model. A server hook synchronizes the setting to a per-agent mode file read by the running Pi extension.

Install this local plugin from the Paseo daemon that hosts the Pi agent. Paseo places the control in the composer toolbar when space permits and in the overflow menu on narrow layouts/mobile. The Pi Orchestrator extension and this companion plugin must both be installed for mode changes to work.
