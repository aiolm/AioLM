import { render } from "@testing-library/react";
import { expect, it } from "vitest";
import DashboardLineChart from "./DashboardLineChart";

function linePaths(maxGapFraction?: number) {
  const { container } = render(
    <DashboardLineChart
      title="CPU"
      series={[{ id: "cpu", label: "CPU", color: "red", values: [10, 20, 30, 40], fill: true }]}
      xFractions={[0, 0.01, 0.9, 0.91]}
      maxGapFraction={maxGapFraction}
      yMax={100}
      yMaxLabel="100%"
      yMinLabel="0%"
      xStartLabel="-120s"
      xMidLabel="-60s"
      xEndLabel="now"
      emptyText="empty"
    />,
  );
  const [area, line] = [...container.querySelectorAll("path")].map((path) => path.getAttribute("d") ?? "");
  return { area: area!, line: line! };
}

it("leaves an unmeasured pause blank in both the line and its fill", () => {
  const { area, line } = linePaths(0.05);
  expect(line.match(/M /g)).toHaveLength(2);
  expect(line.match(/L /g)).toHaveLength(2);
  expect(area.match(/Z/g)).toHaveLength(2);
});

it("joins every sample when no gap limit is given", () => {
  const { area, line } = linePaths();
  expect(line.match(/M /g)).toHaveLength(1);
  expect(area.match(/Z/g)).toHaveLength(1);
});
