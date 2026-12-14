// A foreground service with no network, subprocesses, or stdin dependency.
console.log("FLOWORK_UI_SERVICE_STDOUT");
console.error("FLOWORK_UI_SERVICE_STDERR");
console.log(`FLOWORK_UI_SERVICE_CWD=${process.cwd()}`);

const keepAlive = setInterval(() => {}, 1_000);
// Outlast the screenshot runner's timeout, but never leak an indefinite process.
setTimeout(() => {
	clearInterval(keepAlive);
	process.exitCode = 89;
}, 90_000);
