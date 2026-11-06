// Simulates a framework whose init (module evaluation) takes a while —
// the window where a spindown SIGTERM used to kill the process with 143.
await new Promise((resolve) => setTimeout(resolve, 200));
