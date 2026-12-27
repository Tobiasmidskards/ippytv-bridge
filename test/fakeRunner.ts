import type { CommandRunner, RunError, RunResult } from "../src/appleTV.js";

export interface FakeCall {
  file: string;
  args: string[];
}

/** Fake pyatv: records calls and answers like atvremote. */
export function fakeRunner(
  respond: (command: string, call: FakeCall) => Partial<RunResult> | RunError | void = () => {},
) {
  const calls: FakeCall[] = [];
  const runner: CommandRunner = async (file, args) => {
    const call = { file, args };
    calls.push(call);
    const reply = respond(args.at(-1) ?? "", call);
    if (reply instanceof Error) throw reply;
    return { stdout: "", stderr: "", exitCode: 0, ...(reply ?? {}) };
  };
  return { runner, calls, commands: () => calls.map((call) => call.args.at(-1)) };
}

export function runError(props: Partial<RunError>): RunError {
  return Object.assign(new Error(props.message ?? "fail"), props);
}
