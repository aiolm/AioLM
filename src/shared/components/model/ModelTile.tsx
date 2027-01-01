import Icon from "../display/Icon";
import { modelIconName } from "./ModelIcon";

/** A model maker's mark on a white tile, the same in both themes. */
export default function ModelTile({ model, size = 48 }: { model: string; size?: number }) {
  const icon = Math.round(size * 0.6);
  return (
    <span className="model-tile" aria-hidden="true" style={{ width: size, height: size, borderRadius: Math.round(size * 0.29) }}>
      {model.trim() ? <img src={`/model-icons/${modelIconName(model)}.svg`} alt="" width={icon} height={icon} /> : <Icon name="file" size={icon} />}
    </span>
  );
}
