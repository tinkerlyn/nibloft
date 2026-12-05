import { useState } from "react";
import { customIconId, customIconUrl } from "@nibloft/shared";

/** A link's icon: an emoji, an uploaded icon, or the site's icon (a web address). */
export function LinkIcon({ icon, className = "" }: { icon: string; className?: string }) {
  const [broken, setBroken] = useState(false);
  const custom = customIconId(icon);
  const src = custom ? customIconUrl(custom) : /^(https?:\/\/|\/)/.test(icon) ? icon : null;
  if (!src) return <span className={`inline-flex items-center justify-center ${className}`}>{icon}</span>;
  if (broken) return null;
  return (
    <img
      src={src}
      alt=""
      draggable={false}
      referrerPolicy="no-referrer"
      onError={() => setBroken(true)}
      className={`inline-block rounded-[3px] object-contain ${className}`}
    />
  );
}
