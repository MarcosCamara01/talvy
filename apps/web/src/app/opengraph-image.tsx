import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ImageResponse } from "next/og";

export const alt = "To an agent, your UI is a maze. A blue line runs straight through a white maze.";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

export default async function OpenGraphImage(): Promise<ImageResponse> {
  const [maze, geist] = await Promise.all([
    readFile(join(process.cwd(), "src/app/_social/maze.jpg"), "base64"),
    readFile(join(process.cwd(), "node_modules/geist/dist/fonts/geist-sans/Geist-Regular.ttf")),
  ]);
  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column", alignItems: "center", background: "#fafafa", color: "#171717", fontFamily: "Geist", paddingTop: 64 }}>
        <div style={{ fontSize: 80, letterSpacing: "-0.055em", lineHeight: 1 }}>To an agent, your UI is a maze.</div>
        <div style={{ fontSize: 30, letterSpacing: "-0.02em", color: "#4d4d4d", marginTop: 22 }}>Talvy is the straight line.</div>
        <img src={`data:image/jpeg;base64,${maze}`} alt="" width={1200} height={390} style={{ marginTop: 12 }} />
      </div>
    ),
    { ...size, fonts: [{ name: "Geist", data: geist, weight: 400 }] },
  );
}
