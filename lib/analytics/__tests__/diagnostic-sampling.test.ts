import { sampleDiagnosticOperation } from "../diagnostic-sampling";

it("selects a stable tenth of opaque IDs without depending on their provider prefix", () => {
  for (const prefix of ["call_", "toolu_", "connection:"]) {
    const ids = Array.from(
      { length: 10_000 },
      (_, index) => `${prefix}${index}`,
    );
    const selected = ids.filter((id) => sampleDiagnosticOperation(id));
    expect(selected.length).toBeGreaterThan(850);
    expect(selected.length).toBeLessThan(1150);
    expect(ids.filter((id) => sampleDiagnosticOperation(id))).toEqual(selected);
    expect(ids.filter((id) => sampleDiagnosticOperation(id, 0.1))).toEqual(
      selected,
    );
  }
});

it("selects a stable 1% nested inside the 10% selection of the same IDs", () => {
  const ids = Array.from({ length: 50_000 }, (_, index) =>
    JSON.stringify(["connection", `command-${index}`]),
  );
  const selected = ids.filter((id) => sampleDiagnosticOperation(id, 0.01));
  expect(selected.length).toBeGreaterThan(400);
  expect(selected.length).toBeLessThan(600);
  expect(selected.every((id) => sampleDiagnosticOperation(id))).toBe(true);
  expect(ids.filter((id) => sampleDiagnosticOperation(id, 0.01))).toEqual(
    selected,
  );
});

it("selects a stable 0.1% nested inside the 1% selection of the same IDs", () => {
  const ids = Array.from({ length: 200_000 }, (_, index) =>
    JSON.stringify(["connection", `command-${index}`]),
  );
  const selected = ids.filter((id) => sampleDiagnosticOperation(id, 0.001));
  expect(selected.length).toBeGreaterThan(150);
  expect(selected.length).toBeLessThan(250);
  expect(selected.every((id) => sampleDiagnosticOperation(id, 0.01))).toBe(
    true,
  );
});
