@echo off
rem Stands in for an npm .cmd shim: cmd.exe in front of node.exe, forwarding its tail with
rem %*, which means cmd.exe parses the arguments a second time.
"%ECHO_ARGV_NODE%" "%~dp0echo-argv.mjs" %*
