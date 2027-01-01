import { gunzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { abletonSet, audacityLof, auditionSession, dawFiles, reaperProject, type DawProject } from "../../src/export/daw";
import { xmlEscape } from "../../src/export/daw/xml";
import { defaultChain, type Chain } from "../../src/mix/params";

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
      const rest = body
        .slice(name.length)
        .replace(/\s+([^\s=]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/g, (_, key: string, dq?: string, sq?: string) => {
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

const EVIL = [
  `</Name><x>`,
  `a "quoted" 'name'`,
  "line\nbreak\r\nend",
  "ctrl\u0000\u0007\u001b\ufffe!",
  `"; rm -rf / #`,
  "back`tick'and\"all",
];

function project(names = ["Host - Mic", "Guest"]): DawProject {
  return {
    name: "Take 1",
    sampleRate: 48_000,
    frames: 480_000,
    tempo: 120,
    stems: names.map((name, i) => ({
      file: `Samples/Recorded/${String(i + 1).padStart(2, "0")} ${name.replace(/[^\w -]/g, "_")}.wav`,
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
    expect(value(clip[0], "SampleRef/FileRef/RelativePathType")).toBe("3");
    expect(value(clip[0], "SampleRef/FileRef/RelativePath")).toBe("Samples/Recorded/01 Host - Mic.wav");
    expect(value(clip[0], "SampleRef/FileRef/Path")).toBe("Samples/Recorded/01 Host - Mic.wav");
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
    expect(rpp).toContain('FILE "Samples/Recorded/01 Host - Mic.wav"');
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
    expect(files.map((f) => f.attrs.relativePath)).toEqual(["Samples/Recorded/01 Host - Mic.wav", "Samples/Recorded/02 Guest.wav"]);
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
    expect(audacityLof(project())).toBe(
      'file "Samples/Recorded/01 Host - Mic.wav" offset 0\nfile "Samples/Recorded/02 Guest.wav" offset 0\n',
    );
  });

  it("keeps hostile paths on one quoted line", () => {
    const p = project();
    p.stems[0].file = 'Samples/Recorded/a"b\nc.wav';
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
    expect(files.map((f) => f.path)).toEqual([
      "My-Take- -1-.als",
      "My-Take- -1-.rpp",
      "My-Take- -1-.sesx",
      "My-Take- -1-.lof",
      "README.txt",
      "Ableton Project Info/About.txt",
    ]);
    expect(files[0].data).toBeInstanceOf(Uint8Array);
    expect(files[4].data).toContain("Logic Pro");
    expect(files[4].data).toContain("Samples/Recorded");
    expect(files[4].data).not.toContain("The mix");
  });

  it("explains the mix mapping in the README when a mix is exported", () => {
    const readme = dawFiles(mixed()).find((f) => f.path === "README.txt")!.data;
    expect(readme).toContain("The mix");
    expect(readme).toContain("EQ Eight");
  });
});

function chain(change: (c: Chain) => void = () => {}): Chain {
  const c = defaultChain();
  change(c);
  return c;
}

// Host: EQ band 2 as a +4 dB bell, compressor, saturator, width 150 %, inverted, soloed.
// Guest: defaults. Master: -3 dB with the compressor on.
function mixed(): DawProject {
  const p = project();
  p.stems[0].solo = true;
  p.stems[0].chain = chain((c) => {
    c.eq[2] = { on: true, type: "bell", freq: 400, gainDb: 4, q: 1.5 };
    c.eq[7] = { on: true, type: "highcut48", freq: 16_000, gainDb: 0, q: 0.71 };
    c.compressor = { on: true, thresholdDb: -20, ratio: 4, attackMs: 5, releaseMs: 120, makeupDb: 3 };
    c.saturator = { on: true, driveDb: 12, mix: 0.5 };
    c.width = 1.5;
    c.invert = true;
  });
  p.stems[1].chain = chain((c) => (c.eqOn = false));
  p.master = { gainDb: -3, chain: chain((c) => (c.compressor.on = true)) };
  return p;
}

const devices = (track: Element) => child(track, "DeviceChain/DeviceChain/Devices").children;
const on = (device: Element) => value(device, "On/Manual");

describe("ableton mix", () => {
  it("writes no devices without a mix", () => {
    const root = als(project());
    for (const tag of ["Eq8", "Compressor2", "Saturator", "StereoGain"]) expect(all(root, tag)).toHaveLength(0);
  });

  it("adds EQ Eight, Compressor, Saturator and Utility with the mix values", () => {
    const root = als(mixed());
    const [host, guest] = all(root, "AudioTrack");
    const [eq, comp, sat, util] = devices(host);
    expect(devices(host).map((d) => [d.name, d.attrs.Id])).toEqual([
      ["Eq8", "0"],
      ["Compressor2", "1"],
      ["Saturator", "2"],
      ["StereoGain", "3"],
    ]);
    expect(on(eq)).toBe("true");
    const band = child(eq, "Bands.2/ParameterA");
    expect([value(band, "IsOn/Manual"), value(band, "Mode/Manual"), value(band, "Freq/Manual")]).toEqual(["true", "3", "400"]);
    expect([value(band, "Gain/Manual"), value(band, "Q/Manual")]).toEqual(["4", "1.5"]);
    expect(value(eq, "Bands.7/ParameterA/Mode/Manual")).toBe("7");
    expect(value(eq, "Bands.0/ParameterA/IsOn/Manual")).toBe("false");

    expect(on(comp)).toBe("true");
    expect(Number(value(comp, "Threshold/Manual"))).toBeCloseTo(0.1, 6);
    expect([value(comp, "Ratio/Manual"), value(comp, "Attack/Manual"), value(comp, "Release/Manual"), value(comp, "Gain/Manual")]).toEqual([
      "4",
      "5",
      "120",
      "3",
    ]);

    expect(on(sat)).toBe("true");
    expect([value(sat, "Type/Manual"), value(sat, "PreDrive/Manual"), value(sat, "PostDrive/Manual"), value(sat, "DryWet/Manual")]).toEqual(
      ["0", "12", "-6", "0.5"],
    );

    expect(on(util)).toBe("true");
    expect(value(util, "StereoWidth/Manual")).toBe("1.5");
    expect([value(util, "PhaseInvertL/Manual"), value(util, "PhaseInvertR/Manual"), value(util, "Gain/Manual")]).toEqual([
      "true",
      "true",
      "1",
    ]);

    expect(value(host, "DeviceChain/Mixer/SoloSink")).toBe("true");
    expect(value(guest, "DeviceChain/Mixer/SoloSink")).toBe("false");
    expect(devices(guest).map(on)).toEqual(["false", "false", "false", "false"]);
  });

  it("puts the master chain and level on the Main track", () => {
    const main = child(als(mixed()), "LiveSet/MainTrack");
    expect(devices(main).map((d) => [d.name, on(d)])).toEqual([
      ["Eq8", "true"],
      ["Compressor2", "true"],
      ["Saturator", "false"],
      ["StereoGain", "false"],
    ]);
    expect(Number(value(main, "DeviceChain/Mixer/Volume/Manual"))).toBeCloseTo(0.707946, 5);
  });

  it("moves fader gain above +6 dB to the Utility and silences -60 dB", () => {
    const p = mixed();
    p.stems[0].gainDb = 10;
    p.stems[1].gainDb = -60;
    const [host, guest] = all(als(p), "AudioTrack");
    expect(value(host, "DeviceChain/Mixer/Volume/Manual")).toBe("1.99526238");
    expect(Number(value(devices(host)[3], "Gain/Manual"))).toBeCloseTo(10 ** ((10 - 20 * Math.log10(1.99526238)) / 20), 6);
    expect(Number(value(guest, "DeviceChain/Mixer/Volume/Manual"))).toBeCloseTo(0.000316, 6);
  });

  it("keeps ids unique with devices", () => {
    const root = als(mixed());
    const ids: number[] = [];
    const walk = (e: Element) => {
      if (/(AutomationTarget|ModulationTarget|^Pointee)$/.test(e.name)) ids.push(Number(e.attrs.Id));
      e.children.forEach(walk);
    };
    walk(root);
    expect(new Set(ids).size).toBe(ids.length);
    expect(Number(value(child(root, "LiveSet"), "NextPointeeId"))).toBeGreaterThan(Math.max(...ids));
  });
});

describe("reaper mix", () => {
  it("sets solo, polarity, width and master volume", () => {
    const rpp = reaperProject(mixed());
    expect(rpp).toMatch(/MASTER_VOLUME 0\.707945\d* 0 /);
    const [host, guest] = rpp.split("<TRACK").slice(1);
    expect(host).toContain("MUTESOLO 0 1 0");
    expect(host).toContain("IPHASE 1");
    expect(guest).toContain("IPHASE 0");
    expect(guest).toContain("MUTESOLO 1 0 0");
    // Width applies to stereo tracks only and stops at 100 %.
    expect(host).not.toContain("WIDTH");
    const p = mixed();
    p.stems[1].chain!.width = 0.5;
    expect(reaperProject(p).split("<TRACK")[2]).toMatch(/PANMODE 5\n\s*WIDTH 0\.5\n/);
  });

  it("writes -inf for faders at -60 dB", () => {
    const p = project();
    p.stems[0].gainDb = -60;
    expect(reaperProject(p)).toMatch(/VOLPAN 0 -0\.5 /);
  });
});

describe("audition mix", () => {
  it("marks soloed tracks and sets the master fader", () => {
    const sesx = parseXml(auditionSession(mixed()));
    expect(all(sesx, "audioTrack").map((t) => child(t, "trackAudioParameters").attrs.solo)).toEqual(["true", "false"]);
    const master = all(child(all(sesx, "masterTrack")[0], "trackAudioParameters"), "parameter").find((p) => p.attrs.name === "volume")!;
    expect(Number(master.attrs.parameterValue)).toBeCloseTo(0.707946, 5);
  });
});
