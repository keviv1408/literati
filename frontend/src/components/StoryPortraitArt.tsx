'use client';

import Image from 'next/image';
import { useState } from 'react';
import { storyIntroductionSheet, storyPortrait, type StoryIntroduction } from '@/lib/storyPortraits';
import type { CreatureKind } from './creatures/kind';
import styles from './RewardArt.module.css';

export default function StoryPortraitArt({ creature, take }: { creature: CreatureKind; take?: StoryIntroduction }) {
  const sheet = take && storyIntroductionSheet(creature, take);
  const [loadedSheet, setLoadedSheet] = useState('');
  return <span className={styles.performance} data-creature={creature} data-take={take}>
    <Image src={storyPortrait(creature)} alt="" width={384} height={384} unoptimized draggable={false}
      className={styles.standing} hidden={!!sheet && sheet === loadedSheet} />
    {sheet && <Image key={sheet} src={sheet} alt="" width={1152} height={384} unoptimized draggable={false}
      loading="eager" className={styles.strip} hidden={sheet !== loadedSheet} onLoad={() => setLoadedSheet(sheet)} />}
  </span>;
}
