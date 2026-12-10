// Preloaded into every test file by test/run-tests.mjs (--import). See the note there: with --test-force-exit a file ends in
// process.exit(), and on Windows (Node 24) an exit within about 100 ms of a `fetch` aborts the process when undici's WASM HTTP
// parser finishes compiling in the background ("UV_HANDLE_CLOSING", libuv async.c:76), failing a file whose tests all passed.
// Exiting a moment later, by the process's own clock, lets that compile finish first.
const exit = process.exit.bind(process);
process.exit = (code) => {
  setTimeout(() => exit(code ?? process.exitCode), 250);
};
