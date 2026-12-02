import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { ImageResponse } from 'next/og';

export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';
export const dynamic = 'force-static';

export default async function Image() {
  const mark = await readFile(path.join(process.cwd(), 'public/icons/icon-384x384.png'));
  return new ImageResponse(
    <div style={{
      width: '100%', height: '100%', display: 'flex', flexDirection: 'column',
      alignItems: 'center', justifyContent: 'center', backgroundColor: '#064e3b', color: '#fff9e8',
    }}>
      <img src={'data:image/png;base64,' + mark.toString('base64')} width={144} height={144} alt="" />
      <div style={{ fontSize: 148, lineHeight: 1.12, letterSpacing: -7 }}>Literati</div>
      <div style={{ marginTop: 26, fontSize: 46, color: '#d8efdc' }}>The team card game of memory and deduction.</div>
    </div>,
    size,
  );
}
