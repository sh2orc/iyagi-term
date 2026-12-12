export const RESERVED_LAUNCH_UNCERTAIN_MESSAGE =
  "Reserved shell outcome is unknown. Check the host's existing terminals before starting another shell.";

export class ReservedLaunchUncertainError extends Error {
  constructor(detail = RESERVED_LAUNCH_UNCERTAIN_MESSAGE) {
    super(detail);
    this.name = "ReservedLaunchUncertainError";
  }
}
