// Loaded into a test server and its worker process (NODE_OPTIONS): the worker process stops as soon as it starts.
if (String(process.argv[1]).endsWith("dispatchWorker.js")) {
  console.error("[test] this worker process cannot start");
  process.exit(1);
}
