@echo off
rem Stands in for an npm .cmd shim (npx.cmd, cursor-agent.cmd): cmd.exe in front of node.exe.
"%FAKE_ACP_NODE%" "%~dp0fake-acp-agent.mjs" %*
