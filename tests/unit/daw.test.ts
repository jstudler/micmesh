import { gunzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { abletonSet, audacityLof, auditionSession, dawFiles, reaperProject, type DawProject } from "../../src/export/daw";
import { xmlEscape } from "../../src/export/daw/xml";

type Element = { name: string; attrs: Record<string, string>; children: Element[]; text: string };

const NAME = /^[A-Za-z_:][\w.:-]*$/;
const ENTITY = /&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);)/;
const ILLEGAL = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;

function unescape(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|apos|#\d+);/g, (_, e: string) =>
    e.startsWith("#") ? String.fromCodePoint(Number(e.slice(1))) : { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[e]!,
  );
}

// Minimal XML 1.0 well-formedness check: balanced tags, one root, quoted and
// unique attributes, valid names, entities and characters. Throws on error.
function parseXml(xml: string): Element {
  if (ILLEGAL.test(xml)) throw new Error("illegal character");
  const root: Element = { name: "#document", attrs: {}, children: [], text: "" };
  const stack = [root];
  let i = 0;
  while (i < xml.length) {
    const lt = xml.indexOf("<", i);
    const text = xml.slice(i, lt < 0 ? xml.length : lt);
    if (text.includes(">") || ENTITY.test(text)) throw new Error(`bad text: ${text.slice(0, 40)}`);
    if (stack.length === 1 && text.trim()) throw new Error("text outside root");
    stack.at(-1)!.text += unescape(text);
    if (lt < 0) break;
    if (xml.startsWith("<?", lt)) i = xml.indexOf("?>", lt) + 2;
    else if (xml.startsWith("<!--", lt)) i = xml.indexOf("-->", lt) + 3;
    else if (xml.startsWith("<![CDATA[", lt)) i = xml.indexOf("]]>", lt) + 3;
    else if (xml.startsWith("<!DOCTYPE", lt)) i = xml.indexOf(">", lt) + 1;
    else {
      const end = xml.indexOf(">", lt);
      if (end < 0) throw new Error("unterminated tag");
      const tag = xml.slice(lt + 1, end);
      i = end + 1;
      if (tag.startsWith("/")) {
        const open = stack.pop();
        if (!open || open.name !== tag.slice(1).trim()) throw new Error(`mismatched </${tag.slice(1)}>`);
        continue;
      }
      const selfClosing = tag.endsWith("/");
      const body = selfClosing ? tag.slice(0, -1) : tag;
      const name = body.match(/^\S+/)?.[0] ?? "";
      if (!NAME.test(name)) throw new Error(`bad name ${name}`);
      const attrs: Record<string, string> = {};
      const rest = body.slice(name.length).replace(/\s+([^\s=]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/g, (_, key: string, dq?: string, sq?: string) => {
        if (!NAME.test(key) || key in attrs) throw new Error(`bad attribute ${key}`);
        const value = dq ?? sq ?? "";
        if (ENTITY.test(value)) throw new Error(`bad entity in ${key}`);
        attrs[key] = unescape(value);
        return "";
      });
      if (rest.trim()) throw new Error(`junk in <${name}>: ${rest}`);
      const element: Element = { name, attrs, children: [], text: "" };
      const parent = stack.at(-1)!;
      if (parent === root && root.children.length) throw new Error("second root");
      parent.children.push(element);
      if (!selfClosing) stack.push(element);
    }
    if (i <= 0) throw new Error("unterminated markup");
  }
  if (stack.length !== 1) throw new Error(`unclosed <${stack.at(-1)!.name}>`);
  if (root.children.length !== 1) throw new Error("no root");
  return root.children[0];
}

function all(element: Element, name: string): Element[] {
  const out: Element[] = [];
  const walk = (e: Element) => {
    if (e.name === name) out.push(e);
    e.children.forEach(walk);
  };
  walk(element);
  return out;
}

function child(element: Element, path: string): Element {
  let e = element;
  for (const name of path.split("/")) {
    const next = e.children.find((c) => c.name === name);
    if (!next) throw new Error(`no ${path} in <${element.name}>`);
    e = next;
  }
  return e;
}

const value = (element: Element, path: string) => child(element, path).attrs.Value;

const EVIL = [`</Name><x>`, `a "quoted" 'name'`, "line\nbreak\r\nend", "ctrl\u0000\u0007\u001b\ufffe!", `"; rm -rf / #`, "back`tick'and\"all"];

function project(names = ["Host - Mic", "Guest"]): DawProject {
  return {
    name: "Take 1",
    sampleRate: 48_000,
    frames: 480_000,
    tempo: 120,
    stems: names.map((name, i) => ({
      file: `stems/${String(i + 1).padStart(2, "0")} ${name.replace(/[^\w -]/g, "_")}.wav`,
      name,
      channels: i % 2 ? 2 : 1,
      frames: 480_000,
      gainDb: i === 0 ? -6 : 3,
      pan: i === 0 ? -0.5 : 0.25,
      mute: i === 1,
    })),
  };
}

function als(p: DawProject): Element {
  return parseXml(new TextDecoder().decode(gunzipSync(abletonSet(p))));
}

describe("xml helpers", () => {
  it("escapes markup and strips illegal characters", () => {
    expect(xmlEscape(`<a href="x">'&'\u0000\u0008</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&apos;&amp;&apos;&lt;/a&gt;");
    expect(xmlEscape("a\nb\tc")).toBe("a&#10;b&#9;c");
  });

  it("the test parser rejects malformed XML", () => {
    expect(() => parseXml("<a><b></a></b>")).toThrow();
    expect(() => parseXml('<a x="1" x="2"/>')).toThrow();
    expect(() => parseXml("<a>&</a>")).toThrow();
    expect(() => parseXml('<a x="<"/>')).toThrow();
    expect(() => parseXml("<a/><b/>")).toThrow();
    expect(parseXml('<?xml version="1.0"?><a x="&amp;"><b/>t</a>').attrs.x).toBe("&");
  });
});

describe("ableton", () => {
  it("writes one unwarped audio track per stem at time 0", () => {
    const root = als(project());
    expect(root.name).toBe("Ableton");
    expect(root.attrs.MajorVersion).toBe("5");
    const tracks = all(root, "AudioTrack");
    expect(tracks).toHaveLength(2);
    expect(tracks.map((t) => value(t, "Name/EffectiveName"))).toEqual(["Host - Mic", "Guest"]);

    const [host, guest] = tracks;
    const clip = all(host, "AudioClip");
    expect(clip).toHaveLength(1);
    expect(clip[0].attrs.Time).toBe("0");
    // 10 s at 120 bpm = 20 beats.
    expect(value(clip[0], "CurrentEnd")).toBe("20");
    expect(value(clip[0], "Loop/LoopEnd")).toBe("10");
    expect(value(clip[0], "IsWarped")).toBe("false");
    expect(value(clip[0], "SampleRef/FileRef/RelativePathType")).toBe("1");
    expect(value(clip[0], "SampleRef/FileRef/RelativePath")).toBe("stems/01 Host - Mic.wav");
    expect(value(clip[0], "SampleRef/FileRef/Path")).toBe("stems/01 Host - Mic.wav");
    expect(value(clip[0], "SampleRef/DefaultDuration")).toBe("480000");

    expect(Number(value(host, "DeviceChain/Mixer/Volume/Manual"))).toBeCloseTo(0.501187, 5);
    expect(value(host, "DeviceChain/Mixer/Pan/Manual")).toBe("-0.5");
    expect(value(host, "DeviceChain/Mixer/Speaker/Manual")).toBe("true");
    expect(Number(value(guest, "DeviceChain/Mixer/Volume/Manual"))).toBeCloseTo(1.412538, 5);
    expect(value(guest, "DeviceChain/Mixer/Speaker/Manual")).toBe("false");
    expect(value(child(root, "LiveSet/MainTrack"), "DeviceChain/Mixer/Tempo/Manual")).toBe("120");
  });

  it("uses the tempo for clip lengths and clamps volume to +6 dB", () => {
    const p = project(["Loud"]);
    p.tempo = 90;
    p.stems[0].gainDb = 20;
    const track = all(als(p), "AudioTrack")[0];
    expect(value(all(track, "AudioClip")[0], "CurrentEnd")).toBe("15");
    expect(value(track, "DeviceChain/Mixer/Volume/Manual")).toBe("1.99526238");
  });

  it("keeps ids unique and NextPointeeId above them", () => {
    const root = als(project(["A", "B", "C"]));
    const targets: number[] = [];
    const walk = (e: Element) => {
      if (/(AutomationTarget|ModulationTarget|^Pointee)$/.test(e.name)) targets.push(Number(e.attrs.Id));
      e.children.forEach(walk);
    };
    walk(root);
    expect(targets.length).toBeGreaterThan(100);
    expect(new Set(targets).size).toBe(targets.length);
    expect(Number(value(child(root, "LiveSet"), "NextPointeeId"))).toBeGreaterThan(Math.max(...targets));
    const trackIds = all(root, "AudioTrack").map((t) => t.attrs.Id);
    expect(new Set(trackIds).size).toBe(3);
  });

  it("survives malicious names", () => {
    const root = als(project(EVIL));
    const tracks = all(root, "AudioTrack");
    expect(tracks).toHaveLength(EVIL.length);
    expect(value(tracks[0], "Name/EffectiveName")).toBe("</Name><x>");
    expect(value(tracks[1], "Name/EffectiveName")).toBe(`a "quoted" 'name'`);
    expect(value(tracks[2], "Name/EffectiveName")).toBe("line break end");
    expect(value(tracks[3], "Name/EffectiveName")).toBe("ctrl !");
    expect(all(root, "x")).toHaveLength(0);
  });
});

describe("reaper", () => {
  it("writes one track per stem at position 0", () => {
    const rpp = reaperProject(project());
    expect(rpp.match(/^\s*<TRACK$/gm)).toHaveLength(2);
    expect(rpp.match(/^\s*POSITION 0$/gm)).toHaveLength(2);
    expect(rpp.match(/^\s*LENGTH 10$/gm)).toHaveLength(2);
    expect(rpp).toContain("SAMPLERATE 48000 1 0");
    expect(rpp).toContain("TEMPO 120 4 4");
    expect(rpp).toContain('FILE "stems/01 Host - Mic.wav"');
    expect(rpp).toContain('NAME "Host - Mic"');
    expect(rpp).toMatch(/VOLPAN 0\.501187\d* -0\.5 /);
    expect(rpp).toContain("MUTESOLO 1 0 0");
    expect(rpp.split("\n").filter((l) => l.trim().startsWith("<")).length).toBe(rpp.split("\n").filter((l) => l.trim() === ">").length);
  });

  it("cannot be broken by malicious names", () => {
    const clean = reaperProject(project(EVIL.map((_, i) => `n${i}`)));
    const evil = reaperProject(project(EVIL));
    expect(evil.split("\n")).toHaveLength(clean.split("\n").length);
    const names = evil.match(/^\s*NAME (.*)$/gm)!.map((l) => l.trim().slice(5));
    for (const name of names) {
      const quote = name[0];
      expect(['"', "'", "`"]).toContain(quote);
      expect(name.at(-1)).toBe(quote);
      expect(name.slice(1, -1)).not.toContain(quote);
    }
    expect(names[2]).toBe(`\`a "quoted" 'name'\``);
  });
});

describe("audition", () => {
  it("writes a well-formed session with sample positions", () => {
    const sesx = parseXml(auditionSession(project()));
    const session = child(sesx, "session");
    expect(session.attrs.sampleRate).toBe("48000");
    expect(session.attrs.duration).toBe("480000");
    const tracks = all(sesx, "audioTrack");
    expect(tracks.map((t) => child(t, "trackParameters/name").text)).toEqual(["Host - Mic", "Guest"]);
    const files = all(sesx, "file");
    expect(files.map((f) => f.attrs.relativePath)).toEqual(["stems/01 Host - Mic.wav", "stems/02 Guest.wav"]);
    tracks.forEach((track, i) => {
      const clip = child(track, "audioClip");
      expect(clip.attrs).toMatchObject({ startPoint: "0", endPoint: "480000", sourceOutPoint: "480000", fileID: files[i].attrs.id });
    });
    const pan = all(tracks[0], "parameter").find((p) => p.attrs.name === "Pan")!;
    expect(pan.attrs.parameterValue).toBe("-50");
    const mute = all(tracks[1], "parameter").find((p) => p.attrs.name === "mute")!;
    expect(mute.attrs.parameterValue).toBe("1");
  });

  it("survives malicious names", () => {
    const sesx = parseXml(auditionSession(project(EVIL)));
    expect(all(sesx, "audioTrack").map((t) => child(t, "trackParameters/name").text)[0]).toBe("</Name><x>");
    expect(all(sesx, "x")).toHaveLength(0);
  });
});

describe("audacity", () => {
  it("lists one file per line at offset 0", () => {
    expect(audacityLof(project())).toBe('file "stems/01 Host - Mic.wav" offset 0\nfile "stems/02 Guest.wav" offset 0\n');
  });

  it("keeps hostile paths on one quoted line", () => {
    const p = project();
    p.stems[0].file = 'stems/a"b\nc.wav';
    const lines = audacityLof(p).trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^file "[^"]*" offset 0$/);
  });
});

describe("dawFiles", () => {
  it("returns a project per format plus a README with file-safe names", () => {
    const p = project();
    p.name = 'My/Take: "1"\n';
    const files = dawFiles(p);
    expect(files.map((f) => f.path)).toEqual(["My-Take- -1-.als", "My-Take- -1-.rpp", "My-Take- -1-.sesx", "My-Take- -1-.lof", "README.txt"]);
    expect(files[0].data).toBeInstanceOf(Uint8Array);
    expect(files.at(-1)!.data).toContain("Logic Pro");
  });
});
