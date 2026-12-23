// How long the parts of a start's step took, for the line that says what a start spent its time on (docker/entrypoint.sh): mark("pull") notes the milliseconds since the mark before
// it, the first one since the process began, so that Node's own start and the loading of the modules are in it. text() is "load=120 pull=85 ...": names and numbers, nothing else.
export function stepTimes(now = () => performance.now()) {
  let last = 0;
  const parts = [];
  return {
    mark(name) {
      const t = now();
      parts.push(`${name}=${Math.max(0, Math.round(t - last))}`);
      last = t;
    },
    text: () => parts.join(" "),
  };
}
