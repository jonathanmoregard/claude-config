// Keep `scripts/e2e-run --command` alive until its service is stopped.
const keepAlive = setInterval(() => {}, 2 ** 31 - 1);
const stop = (): void => clearInterval(keepAlive);
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
process.stdout.write("klaffat-app-runner: holding app\n");
