if (typeof document !== "undefined") {
  // Let React report updates that escape act() in DOM tests.
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
}
