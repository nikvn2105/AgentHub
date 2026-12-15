@ECHO off
SETLOCAL
SET "AGENTHUB_FAKE_SHIM=fallback"
SET "runtime=node"
"%runtime%" "%~dp0fake-codex.js" %*
