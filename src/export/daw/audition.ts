// Adobe Audition multitrack session (.sesx). Modelled on sessions saved by
// Audition 14–22 found in public repositories (session/tracks/audioTrack with
// Audition.Fader, Audition.Mute and Audition.StereoPanner components, audioClip
// with startPoint/endPoint in session samples, files/file with relativePath).
// Untested in Audition. Fader volume is assumed to be linear gain (1 = 0 dB)
// and pan to run from -100 to 100, as in the saved sessions. A mix sets the
// faders, pan, mute and solo; effects are not written.

import { clamp, DEFAULT_TEMPO, faderGain, num, type DawProject } from "./types";
import { cleanName, xmlEscape } from "./xml";

const MASTER_ID = 10000;

function guid(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
}

export function auditionSession(project: DawProject): string {
  let guids = 0;
  const component = (componentId: string, id: string, name: string, params: string) =>
    `<component componentGuid="${guid(++guids)}" componentID="${componentId}" id="${id}" name="${name}" powered="true">${params}</component>`;
  const mixer = (prefix: "track" | "clip", gain: number, pan: number, mute: boolean) =>
    component(
      "Audition.Fader",
      prefix === "track" ? "trackFader" : "clipGain",
      "volume",
      `<parameter index="0" name="volume" parameterValue="${num(gain)}"/><parameter index="1" name="static gain" parameterValue="1"/>`,
    ) +
    component(
      "Audition.Mute",
      `${prefix}Mute`,
      "Mute",
      `<parameter index="0" parameterValue="0"/><parameter index="1" name="mute" parameterValue="${mute ? 1 : 0}"/>`,
    ) +
    component(
      "Audition.StereoPanner",
      `${prefix}Pan`,
      "StereoPanner",
      `<parameter index="0" name="Pan" parameterValue="${num(pan * 100)}"/>`,
    );

  const rate = Math.round(project.sampleRate);
  const tracks = project.stems.map((stem, i) => {
    const frames = Math.round(stem.frames);
    const channelType = stem.channels === 2 ? "stereo" : "mono";
    const channels = Array.from({ length: stem.channels }, (_, c) => `<channel index="${c}" sourceIndex="${c}"/>`).join("");
    return (
      `<audioTrack automationLaneOpenState="false" id="${MASTER_ID + 1 + i}" index="${i + 1}" select="false" visible="true">` +
      `<trackParameters trackHeight="134" trackHue="-1" trackMinimized="false"><name>${xmlEscape(cleanName(stem.name))}</name></trackParameters>` +
      `<trackAudioParameters audioChannelType="${channelType}" automationMode="1" monitoring="false" recordArmed="false" solo="${stem.solo === true}" soloSafe="false">` +
      `<trackOutput outputID="${MASTER_ID}" type="trackID"/><trackInput inputID="-1"/>` +
      mixer("track", clamp(faderGain(stem.gainDb), 0, 3.981), clamp(stem.pan, -1, 1), stem.mute) +
      `</trackAudioParameters>` +
      `<audioClip clipAutoCrossfade="true" crossFadeHeadClipID="-1" crossFadeTailClipID="-1" endPoint="${frames}" fileID="${i}" hue="-1" id="${i}" lockedInTime="false" looped="false" name="${xmlEscape(cleanName(stem.name))}" offline="false" select="false" sourceInPoint="0" sourceOutPoint="${frames}" startPoint="0" zOrder="${i}">` +
      mixer("clip", 1, 0, false) +
      `<fadeIn crossFadeLinkType="linkedSymmetric" endPoint="0" shape="19" startPoint="0" type="log"/>` +
      `<fadeOut crossFadeLinkType="linkedSymmetric" endPoint="${frames}" shape="19" startPoint="${frames}" type="log"/>` +
      `<channelMap>${channels}</channelMap></audioClip></audioTrack>`
    );
  });
  const files = project.stems.map((stem, i) => {
    const path = xmlEscape(stem.file);
    return `<file absolutePath="${path}" id="${i}" mediaHandler="AmioWav" relativePath="${path}"/>`;
  });
  const tempo = num(project.tempo ?? DEFAULT_TEMPO);
  const master =
    `<masterTrack automationLaneOpenState="false" id="${MASTER_ID}" index="${project.stems.length + 1}" select="false" visible="true">` +
    `<trackParameters trackHeight="134" trackHue="-1" trackMinimized="false"><name>Mix</name></trackParameters>` +
    `<trackAudioParameters audioChannelType="stereo" automationMode="1" monitoring="false" recordArmed="false" solo="false" soloSafe="true">` +
    `<trackOutput outputID="1" type="hardwareOutput"/><trackInput inputID="-1"/>` +
    mixer("track", clamp(faderGain(project.master?.gainDb ?? 0), 0, 3.981), 0, false) +
    `</trackAudioParameters></masterTrack>`;

  return [
    `<?xml version="1.0" encoding="UTF-8" standalone="no" ?>`,
    `<!DOCTYPE sesx>`,
    `<sesx version="1.9">`,
    `<session appVersion="14.0" audioChannelType="stereo" bitDepth="24" duration="${Math.round(project.frames)}" sampleRate="${rate}">`,
    `<name>${xmlEscape(cleanName(project.name))}.sesx</name>`,
    `<tracks>`,
    ...tracks,
    master,
    `</tracks>`,
    `<sessionState ctiPosition="0" smpteStart="0">` +
      `<timeFormatState beatsPerBar="4" beatsPerMinute="${tempo}" linkToDefaultTimeSettings="true" noteLength="4" subdivisions="16" timeFormat="timeFormatDecimal"/>` +
      `</sessionState>`,
    `<clipGroups/>`,
    `</session>`,
    `<files>`,
    ...files,
    `</files>`,
    `</sesx>`,
    ``,
  ].join("\n");
}
