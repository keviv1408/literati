"use client";

import { t } from '@/lib/i18n';
import React from "react";
import Image from "next/image";
import { preload } from 'react-dom';
import { getAvatarColor, getAvatarCreature } from "@/utils/avatar";
import { storyGrabSheet, storyPortrait } from '@/lib/storyPortraits';
import styles from "./AvatarPlatform.module.css";

type AvatarSize = "xs" | "sm" | "md" | "lg" | "xl";

const SIZE_STYLES: Record<AvatarSize, string> = {
  xs: "w-6 h-6",
  sm: "w-8 h-8",
  md: "w-10 h-10",
  lg: "w-14 h-14",
  xl: "w-20 h-20",
};

export interface AvatarProps {
  /** The player's display name — drives the background colour and the fallback portrait. */
  displayName: string;
  /** One of the backend's `avatar-1..12` ids. Falls back to a name-derived portrait. */
  avatarId?: string | null;
  /** Visual size of the avatar.  Defaults to "md". */
  size?: AvatarSize;
  /** Extra CSS class names forwarded to the outer `<div>`. */
  className?: string;
  /** Accessible label.  Defaults to `"Avatar for {displayName}"`. */
  "aria-label"?: string;
  /** Whether to show a tooltip with the full display name on hover. */
  showTooltip?: boolean;
  variant?: 'portrait' | 'platform' | 'story';
}

const Avatar: React.FC<AvatarProps> = ({
  displayName,
  avatarId,
  size = "md",
  className = "",
  "aria-label": ariaLabel,
  showTooltip = false,
  variant = 'portrait',
}) => {
  const platform = variant !== 'portrait';
  const color = getAvatarColor(displayName);
  const label = ariaLabel ?? t('shared.avatarFor', { name: displayName });
  const creature = getAvatarCreature(avatarId, displayName);
  const story = variant === 'story';
  if (story) preload(storyGrabSheet(creature), { as: 'image' });

  return (
    <div
      className={[
        platform ? styles.platform : "inline-flex items-center justify-center select-none flex-shrink-0 rounded-full overflow-hidden",
        SIZE_STYLES[size],
        className,
      ]
        .filter(Boolean)
        .join(" ")}
      role="img"
      data-creature={creature}
      data-story-portrait={story ? '' : undefined}
      aria-label={label}
      title={showTooltip ? displayName : undefined}
      style={platform ? undefined : {
        backgroundColor: color.bg,
        // Subtle inset ring for depth on dark backgrounds
        boxShadow: "inset 0 0 0 1.5px rgba(255,255,255,0.15)",
      }}
    >
      <Image unoptimized width={story ? 640 : 192} height={story ? 640 : 192}
        src={story ? storyPortrait(creature) : `/creatures/${platform ? 'platform/' : ''}${creature}.webp`}
        alt="" className="h-full w-full object-contain" draggable={false} />
    </div>
  );
};

export default Avatar;
