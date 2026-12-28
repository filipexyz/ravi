export const UPDATE_EPOCH_ENV = "RAVI_UPDATE_RESTART_EPOCH";
// The CLI imports this before applying the state environment. Consume the
// launch fact once, before the entry point can start any child process.
export const launchUpdateEpoch = process.env[UPDATE_EPOCH_ENV];
delete process.env[UPDATE_EPOCH_ENV];
