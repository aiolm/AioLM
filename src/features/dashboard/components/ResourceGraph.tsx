import type { ReactNode } from "react";
import Icon from "@/shared/components/display/Icon";
import { buildLinePath } from "../lib/chartPath";

const VIEW_WIDTH = 292;
const VIEW_HEIGHT = 42;

export interface ResourceGraphProps {
  tone: "gpu" | "vram" | "cpu" | "ram";
  title: string;
  /** Replaces the title when it has to be chosen, as with several GPUs. */
  titleControl?: ReactNode;
  note: string;
  /** More about the hardware, offered beside the reading. */
  help?: ReactNode;
  value: string;
  unit: string;
  values: readonly (number | null)[];
  xFractions: readonly number[];
  /** Neighbors farther apart than this fraction of the width are not joined. */
  maxGapFraction: number;
  max: number;
  emptyText: string;
  /** Leaves out the details beside the title. */
  condensed?: boolean;
}

/** One reading over the last two minutes: the figure, then a small line of how it moved. */
export default function ResourceGraph({
  tone, title, titleControl, note, help, value, unit, values, xFractions, maxGapFraction, max, emptyText, condensed = false,
}: ResourceGraphProps) {
  const { strokePath, areaPath } = buildLinePath([...values], xFractions, maxGapFraction, max, VIEW_WIDTH, 1, VIEW_HEIGHT - 2);
  return (
    <article className="resource-graph" data-resource={tone}>
      <div className="resource-graph__line">
        <Icon name={tone} size={16} className="resource-graph__icon" />
        {titleControl ? <><h3 className="sr-only">{title}</h3>{titleControl}</> : <h3 className="resource-graph__title">{title}</h3>}
        <span className="resource-graph__note" title={note || undefined}>{condensed ? "" : note}</span>
        {!condensed && help}
        <strong className="resource-graph__value">{value}{unit && <span>{unit}</span>}</strong>
      </div>
      <div className="resource-graph__plot">
        <svg viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`} preserveAspectRatio="none" role="img" aria-label={`${title} ${value}${unit}`}>
          {areaPath && <path className="resource-graph__area" d={areaPath} />}
          {strokePath && <path className="resource-graph__stroke" d={strokePath} vectorEffect="non-scaling-stroke" />}
        </svg>
        {!strokePath && !condensed && <span className="resource-graph__empty">{emptyText}</span>}
      </div>
    </article>
  );
}
