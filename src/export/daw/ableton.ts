// Ableton Live 12 set (.als = gzip-compressed XML). The skeleton (track,
// mixer, sequencer, main/pre-hear track, scenes and transport elements) follows
// daitomanabe/als-generator scripts/build_als.py, whose output its author
// reports opening in Live 12.4; the unwarped-clip details (loop and markers in
// seconds, IsWarped false) follow akshayverma99/AAF-To-Ableton. Untested in
// Live itself. The set is written as part of a Live project: it sits in the
// project folder next to "Ableton Project Info" and references its samples
// project-relative (RelativePathType 3), as Live does for recorded samples.
//
// Mix chains become stock devices (EQ Eight, Compressor, Saturator, Utility).
// Their parameter elements follow the names and order of sets saved by Live
// (as reproduced by devicedaw/device src/live/devices.rs and the DawVert
// Ableton dataset); Live fills in any parameter a device element leaves out.

import { gzipSync } from "fflate";
import { clamp, dbToGain, DEFAULT_TEMPO, num, SILENCE_DB, type DawChain, type DawProject, type DawStem } from "./types";
import { cleanName, xmlEscape } from "./xml";

const SCENES = 8;
const MIN_VOLUME = 0.0003162277571;
const MAX_VOLUME = 1.99526238;
const MAX_VOLUME_DB = 20 * Math.log10(MAX_VOLUME);
// Live's 4/4 time-signature code.
const FOUR_FOUR = 201;

type Ids = () => number;

const MPE =
  '<MpeSettings><ZoneType Value="0"/><FirstNoteChannel Value="1"/><LastNoteChannel Value="15"/></MpeSettings><MpePitchBendUsesTuning Value="true"/>';
const TRANSFORM_VIEW =
  '<AutomationTransformViewState><IsTransformPending Value="false"/><TimeAndValueTransforms/></AutomationTransformViewState>';

function routing(input: string, inputLower: string, output: string, outputUpper: string, outputLower: string): string {
  return (
    `<AudioInputRouting><Target Value="${input}"/><UpperDisplayString Value="Ext. In"/><LowerDisplayString Value="${inputLower}"/>${MPE}</AudioInputRouting>` +
    `<MidiInputRouting><Target Value="MidiIn/External.All/-1"/><UpperDisplayString Value="Ext: All Ins"/><LowerDisplayString Value=""/>${MPE}</MidiInputRouting>` +
    `<AudioOutputRouting><Target Value="${output}"/><UpperDisplayString Value="${outputUpper}"/><LowerDisplayString Value="${outputLower}"/>${MPE}</AudioOutputRouting>` +
    `<MidiOutputRouting><Target Value="MidiOut/None"/><UpperDisplayString Value="None"/><LowerDisplayString Value=""/>${MPE}</MidiOutputRouting>`
  );
}

function automationLanes(device: number, envelope: number, height: number): string {
  return (
    `<AutomationLanes><AutomationLanes><AutomationLane Id="0"><SelectedDevice Value="${device}"/><SelectedEnvelope Value="${envelope}"/>` +
    `<IsContentSelectedInDocument Value="false"/><LaneHeight Value="${height}"/></AutomationLane></AutomationLanes>` +
    `<AreAdditionalAutomationLanesFolded Value="false"/></AutomationLanes>` +
    `<ClipEnvelopeChooserViewState><SelectedDevice Value="0"/><SelectedEnvelope Value="0"/><PreferModulationVisible Value="false"/></ClipEnvelopeChooserViewState>`
  );
}

function target(tag: string, id: number): string {
  return `<${tag} Id="${id}"><LockEnvelope Value="0"/></${tag}>`;
}

function toggle(tag: string, on: boolean, ids: Ids): string {
  return (
    `<${tag}><LomId Value="0"/><Manual Value="${on}"/>${target("AutomationTarget", ids())}` +
    `<MidiCCOnOffThresholds><Min Value="64"/><Max Value="127"/></MidiCCOnOffThresholds></${tag}>`
  );
}

// Choices (modulation false) have a controller range but no modulation target.
function param(tag: string, value: number, min: number, max: number, ids: Ids, modulation = true): string {
  return (
    `<${tag}><LomId Value="0"/><Manual Value="${num(clamp(value, min, max))}"/>` +
    `<MidiControllerRange><Min Value="${num(min)}"/><Max Value="${num(max)}"/></MidiControllerRange>` +
    `${target("AutomationTarget", ids())}${modulation ? target("ModulationTarget", ids()) : ""}</${tag}>`
  );
}

function deviceHeader(ids: Ids, timeable = 0, on = true): string {
  return (
    `<LomId Value="0"/><LomIdView Value="0"/><IsExpanded Value="true"/><BreakoutIsExpanded Value="false"/>${toggle("On", on, ids)}` +
    `<ModulationSourceCount Value="0"/><ParametersListWrapper LomId="0"/><Pointee Id="${ids()}"/>` +
    `<LastSelectedTimeableIndex Value="${timeable}"/><LastSelectedClipEnvelopeIndex Value="0"/><LastPresetRef><Value/></LastPresetRef>` +
    `<LockedScripts/><IsFolded Value="false"/><ShouldShowPresetName Value="false"/><UserName Value=""/><Annotation Value=""/>` +
    `<SourceContext><Value/></SourceContext><MpePitchBendUsesTuning Value="true"/><ViewData Value="{}"/>`
  );
}

function mixer(ids: Ids, volume: number, pan: number, on: boolean, width: number, extra = "", timeable = 0, solo = false): string {
  return (
    `<Mixer>${deviceHeader(ids, timeable)}<Sends/>${toggle("Speaker", on, ids)}<SoloSink Value="${solo}"/><PanMode Value="0"/>` +
    param("Pan", pan, -1, 1, ids) +
    param("SplitStereoPanL", -1, -1, 1, ids) +
    param("SplitStereoPanR", 1, -1, 1, ids) +
    param("Volume", volume, MIN_VOLUME, MAX_VOLUME, ids) +
    `<ViewStateSessionTrackWidth Value="${width}"/>` +
    `<CrossFadeState><LomId Value="0"/><Manual Value="1"/>${target("AutomationTarget", ids())}` +
    `<MidiControllerRange><Min Value="0"/><Max Value="2"/></MidiControllerRange></CrossFadeState><SendsListWrapper LomId="0"/>${extra}</Mixer>`
  );
}

function clipSlots(): string {
  let slots = "";
  for (let i = 0; i < SCENES; i++)
    slots += `<ClipSlot Id="${i}"><LomId Value="0"/><ClipSlot><Value/></ClipSlot><HasStop Value="true"/><NeedRefreeze Value="true"/></ClipSlot>`;
  return `<ClipSlotList>${slots}</ClipSlotList>`;
}

function sequencer(ids: Ids, monitoring: number, events: string): string {
  const modulation = [
    "Volume",
    "Transposition",
    "TransientEnvelope",
    "GrainSize",
    "Flux",
    "SampleOffset",
    "ComplexProFormants",
    "ComplexProEnvelope",
  ]
    .map((name) => target(`${name}ModulationTarget`, ids()))
    .join("");
  return (
    `${deviceHeader(ids)}${clipSlots()}<MonitoringEnum Value="${monitoring}"/><KeepRecordMonitoringLatency Value="true"/>` +
    `<Sample><ArrangerAutomation>${events ? `<Events>${events}</Events>` : "<Events/>"}${TRANSFORM_VIEW}</ArrangerAutomation></Sample>` +
    `${modulation}<PitchViewScrollPosition Value="-1073741824"/><SampleOffsetModulationScrollPosition Value="-1073741824"/>` +
    `<Recorder><IsArmed Value="false"/><TakeCounter Value="1"/></Recorder>`
  );
}

function trackHeader(name: string, userName: string, colour: number, envelopes = "<Envelopes/>", unfolded = false): string {
  return (
    `<LomId Value="0"/><LomIdView Value="0"/><IsContentSelectedInDocument Value="false"/><PreferredContentViewMode Value="0"/>` +
    `<TrackDelay><Value Value="0"/><IsValueSampleBased Value="false"/></TrackDelay>` +
    `<Name><EffectiveName Value="${name}"/><UserName Value="${userName}"/><Annotation Value=""/><MemorizedFirstClipName Value=""/></Name>` +
    `<Color Value="${colour}"/><AutomationEnvelopes>${envelopes}</AutomationEnvelopes><TrackGroupId Value="-1"/><TrackUnfolded Value="${unfolded}"/>` +
    `<DevicesListWrapper LomId="0"/><ClipSlotsListWrapper LomId="0"/><ArrangementClipsListWrapper LomId="0"/><TakeLanesListWrapper LomId="0"/>` +
    `<ViewData Value="{}"/><TakeLanes><TakeLanes/><AreTakeLanesFolded Value="true"/></TakeLanes><LinkedTrackGroupId Value="-1"/>`
  );
}

function deviceChain(devices: string): string {
  return `<DeviceChain>${devices ? `<Devices>${devices}</Devices>` : "<Devices/>"}<SignalModulations/></DeviceChain>`;
}

function effect(tag: string, index: number, on: boolean, body: string, ids: Ids): string {
  return `<${tag} Id="${index}">${deviceHeader(ids, 0, on)}<OverwriteProtectionNumber Value="3075"/>${body}</${tag}>`;
}

// EQ Eight band modes share our band type order: 0 low cut 48 dB/oct, 1 low
// cut 12, 2 low shelf, 3 bell, 4 notch, 5 high shelf, 6 high cut 12, 7 high cut 48.
const EQ8_MODES = ["lowcut48", "lowcut12", "lowshelf", "bell", "notch", "highshelf", "highcut12", "highcut48"];

function eqEight(chain: DawChain, index: number, ids: Ids): string {
  let bands = "";
  for (let i = 0; i < 8; i++) {
    const band = chain.eq[i];
    const mode = Math.max(0, EQ8_MODES.indexOf(band?.type ?? "bell"));
    // Side B (mid/side editing) is unused in stereo mode: a copy of A.
    const side = (tag: string) =>
      `<${tag}>${toggle("IsOn", band?.on === true, ids)}` +
      param("Mode", mode, 0, 7, ids, false) +
      param("Freq", band?.freq ?? 1000, 10, 22000, ids) +
      param("Gain", band?.gainDb ?? 0, -15, 15, ids) +
      param("Q", band?.q ?? 0.7071067812, 0.1, 18, ids) +
      `</${tag}>`;
    bands += `<Bands.${i}>${side("ParameterA")}${side("ParameterB")}</Bands.${i}>`;
  }
  const body =
    bands +
    `<Precision Value="0"/><Mode Value="0"/><EditMode Value="false"/><SelectedBand Value="0"/>` +
    param("GlobalGain", 0, -12, 12, ids) +
    param("Scale", 1, -2, 2, ids) +
    toggle("AdaptiveQ", false, ids);
  return effect("Eq8", index, chain.eqOn, body, ids);
}

const SIDECHAIN_MPE = '<MpeSettings><ZoneType Value="0"/><FirstNoteChannel Value="1"/><LastNoteChannel Value="15"/></MpeSettings>';

// Threshold is linear amplitude, attack/release in ms, Gain (makeup) in dB.
// Peak detection with a 6 dB knee like the mixer's compressor.
function compressor(chain: DawChain, index: number, ids: Ids): string {
  const c = chain.compressor;
  const body =
    param("Threshold", dbToGain(c.thresholdDb), MIN_VOLUME, MAX_VOLUME, ids) +
    param("Ratio", c.ratio, 1, 3.40282326e38, ids) +
    param("ExpansionRatio", 1.15, 1, 2, ids) +
    param("Attack", c.attackMs, 0.01, 1000, ids) +
    param("Release", c.releaseMs, 1, 3000, ids) +
    toggle("AutoReleaseControlOnOff", false, ids) +
    param("Gain", c.makeupDb, -36, 36, ids) +
    toggle("GainCompensation", false, ids) +
    param("DryWet", 1, 0, 1, ids) +
    param("Model", 0, 0, 2, ids, false) +
    param("LegacyModel", 1, 0, 2, ids, false) +
    toggle("LogEnvelope", true, ids) +
    param("LegacyEnvFollowerMode", 0, 0, 2, ids, false) +
    param("Knee", 6, 0, 18, ids) +
    param("LookAhead", 0, 0, 2, ids, false) +
    toggle("SideListen", false, ids) +
    `<SideChain>${toggle("OnOff", false, ids)}<RoutedInput><Routable><Target Value="AudioIn/None"/>` +
    `<UpperDisplayString Value="No Output"/><LowerDisplayString Value=""/>${SIDECHAIN_MPE}</Routable>` +
    `${param("Volume", 1, MIN_VOLUME, 15.8489332, ids)}</RoutedInput>${param("DryWet", 1, 0, 1, ids)}</SideChain>` +
    `<SideChainEq>${toggle("On", false, ids)}${param("Mode", 4, 0, 5, ids, false)}${param("Freq", 800, 30, 15000, ids)}` +
    `${param("Q", 0.7071067691, 0.1, 12, ids)}${param("Gain", 0, -15, 15, ids)}</SideChainEq>` +
    `<Live8LegacyMode Value="false"/><ViewMode Value="2"/><IsOutputCurveVisible Value="false"/><RmsTimeShort Value="8"/>` +
    `<RmsTimeLong Value="250"/><ReleaseTimeShort Value="15"/><ReleaseTimeLong Value="1500"/><CrossfaderSmoothingTime Value="10"/>`;
  return effect("Compressor2", index, c.on, body, ids);
}

// The mixer's saturator is a tanh soft clip with its output lowered by half the
// drive; Analog Clip (Type 0) is the closest Saturator curve, Drive maps to
// PreDrive and the compensation to PostDrive. The colour section stays off.
function saturator(chain: DawChain, index: number, ids: Ids): string {
  const s = chain.saturator;
  const body =
    param("PreDrive", s.driveDb, -36, 36, ids) +
    param("Type", 0, 0, 6, ids, false) +
    param("BaseDrive", 0, -36, 36, ids) +
    toggle("ColorOn", false, ids) +
    param("ColorFrequency", 1000, 30, 18500, ids) +
    param("ColorWidth", 0.5, 0, 1, ids) +
    param("ColorDepth", 0, -24, 24, ids) +
    toggle("PostClip", false, ids) +
    param("PostDrive", -s.driveDb / 2, -36, 0, ids) +
    param("DryWet", s.mix, 0, 1, ids);
  return effect("Saturator", index, s.on, body, ids);
}

// Width (1 = 100 %), polarity on both sides, and gain above the fader's +6 dB.
function utility(chain: DawChain, gainDb: number, index: number, ids: Ids): string {
  const width = clamp(chain.width, 0, 4);
  const on = Math.abs(width - 1) > 1e-6 || chain.invert || gainDb > 1e-6;
  const body =
    toggle("PhaseInvertL", chain.invert, ids) +
    toggle("PhaseInvertR", chain.invert, ids) +
    param("ChannelMode", 1, 0, 3, ids, false) +
    param("StereoWidth", width, 0, 4, ids) +
    param("MidSideBalance", 1, 0, 2, ids) +
    `<MidSideBalanceOn Value="false"/>` +
    toggle("Mono", false, ids) +
    toggle("BassMono", false, ids) +
    `<BassMonoAudition Value="false"/>` +
    param("BassMonoFrequency", 120, 50, 500, ids) +
    param("Balance", 0, -1, 1, ids) +
    param("Gain", dbToGain(gainDb), 0, 56.2341309, ids) +
    param("LegacyGain", 0, -35, 35, ids) +
    toggle("Mute", false, ids) +
    toggle("DcFilter", false, ids) +
    `<LegacyMode Value="false"/>`;
  return effect("StereoGain", index, on, body, ids);
}

// Live's fader stops at +6 dB; a higher level puts the rest on the Utility.
function fader(gainDb: number): { volume: number; extraDb: number } {
  if (!Number.isFinite(gainDb) || gainDb <= SILENCE_DB) return { volume: MIN_VOLUME, extraDb: 0 };
  return { volume: clamp(dbToGain(gainDb), MIN_VOLUME, MAX_VOLUME), extraDb: Math.max(0, gainDb - MAX_VOLUME_DB) };
}

function chainDevices(chain: DawChain | undefined, extraDb: number, ids: Ids): string {
  if (!chain) return "";
  return eqEight(chain, 0, ids) + compressor(chain, 1, ids) + saturator(chain, 2, ids) + utility(chain, extraDb, 3, ids);
}

function audioClip(stem: DawStem, name: string, colour: number, sampleRate: number, tempo: number): string {
  const seconds = num(stem.frames / sampleRate);
  const beats = (stem.frames / sampleRate) * (tempo / 60);
  const end = num(beats);
  const path = xmlEscape(stem.file);
  // Unwarped clips keep loop and marker positions in seconds of the sample.
  return (
    `<AudioClip Id="0" Time="0"><LomId Value="0"/><LomIdView Value="0"/><CurrentStart Value="0"/><CurrentEnd Value="${end}"/>` +
    `<Loop><LoopStart Value="0"/><LoopEnd Value="${seconds}"/><StartRelative Value="0"/><LoopOn Value="false"/>` +
    `<OutMarker Value="${seconds}"/><HiddenLoopStart Value="0"/><HiddenLoopEnd Value="${seconds}"/></Loop>` +
    `<Name Value="${name}"/><Annotation Value=""/><Color Value="${colour}"/><LaunchMode Value="0"/><LaunchQuantisation Value="0"/>` +
    `<TimeSignature><TimeSignatures><RemoteableTimeSignature Id="0"><Numerator Value="4"/><Denominator Value="4"/><Time Value="0"/>` +
    `</RemoteableTimeSignature></TimeSignatures></TimeSignature><Envelopes><Envelopes/></Envelopes>` +
    `<ScrollerTimePreserver><LeftTime Value="0"/><RightTime Value="${end}"/></ScrollerTimePreserver>` +
    `<TimeSelection><AnchorTime Value="0"/><OtherTime Value="0"/></TimeSelection><Legato Value="false"/><Ram Value="false"/>` +
    `<GrooveSettings><GrooveId Value="-1"/></GrooveSettings><Disabled Value="false"/><VelocityAmount Value="0"/>` +
    `<FollowAction><FollowTime Value="4"/><IsLinked Value="true"/><LoopIterations Value="1"/><FollowActionA Value="4"/><FollowActionB Value="0"/>` +
    `<FollowChanceA Value="100"/><FollowChanceB Value="0"/><JumpIndexA Value="1"/><JumpIndexB Value="1"/><FollowActionEnabled Value="false"/></FollowAction>` +
    `<Grid><FixedNumerator Value="1"/><FixedDenominator Value="16"/><GridIntervalPixel Value="20"/><Ntoles Value="2"/><SnapToGrid Value="true"/><Fixed Value="false"/></Grid>` +
    `<FreezeStart Value="0"/><FreezeEnd Value="0"/><IsWarped Value="false"/><TakeId Value="-1"/><IsInKey Value="true"/>` +
    `<ScaleInformation><Root Value="0"/><Name Value="0"/></ScaleInformation>` +
    `<SampleRef><FileRef><RelativePathType Value="3"/><RelativePath Value="${path}"/><Path Value="${path}"/><Type Value="2"/>` +
    `<LivePackName Value=""/><LivePackId Value=""/><OriginalFileSize Value="0"/><OriginalCrc Value="0"/><SourceHint Value=""/></FileRef>` +
    `<LastModDate Value="0"/><SourceContext/><SampleUsageHint Value="0"/><DefaultDuration Value="${Math.round(stem.frames)}"/>` +
    `<DefaultSampleRate Value="${Math.round(sampleRate)}"/><SamplesToAutoWarp Value="0"/></SampleRef>` +
    `<Onsets><UserOnsets/><HasUserOnsets Value="false"/></Onsets><WarpMode Value="0"/>` +
    `<GranularityTones Value="30"/><GranularityTexture Value="65"/><FluctuationTexture Value="25"/><TransientResolution Value="6"/>` +
    `<TransientLoopMode Value="2"/><TransientEnvelope Value="100"/><ComplexProFormants Value="100"/><ComplexProEnvelope Value="128"/>` +
    `<Sync Value="false"/><HiQ Value="true"/><Fade Value="true"/>` +
    `<Fades><FadeInLength Value="0"/><FadeOutLength Value="0"/><ClipFadesAreInitialized Value="true"/><CrossfadeInState Value="0"/>` +
    `<FadeInCurveSkew Value="0"/><FadeInCurveSlope Value="0"/><FadeOutCurveSkew Value="0"/><FadeOutCurveSlope Value="0"/>` +
    `<IsDefaultFadeIn Value="true"/><IsDefaultFadeOut Value="true"/></Fades>` +
    `<PitchCoarse Value="0"/><PitchFine Value="0"/><SampleVolume Value="1"/>` +
    `<WarpMarkers><WarpMarker Id="0" SecTime="0" BeatTime="0"/><WarpMarker Id="1" SecTime="${seconds}" BeatTime="${end}"/></WarpMarkers>` +
    `<SavedWarpMarkersForStretched/><MarkersGenerated Value="false"/><IsSongTempoLeader Value="false"/></AudioClip>`
  );
}

function audioTrack(stem: DawStem, index: number, project: DawProject, tempo: number, ids: Ids): string {
  const name = xmlEscape(cleanName(stem.name));
  const colour = Math.round(clamp(stem.colour ?? (index * 7 + 1) % 70, 0, 69));
  const { volume, extraDb } = fader(stem.gainDb);
  const devices = chainDevices(stem.chain, stem.chain ? extraDb : 0, ids);
  return (
    `<AudioTrack Id="${8 + index}" SelectedToolPanel="3" SelectedTransformationName="" SelectedGeneratorName="">` +
    trackHeader(name, name, colour, "<Envelopes/>", true) +
    `<SavedPlayingSlot Value="-1"/><SavedPlayingOffset Value="0"/><Freeze Value="false"/><NeedArrangerRefreeze Value="true"/><PostProcessFreezeClips Value="0"/>` +
    `<DeviceChain>${automationLanes(1, 0, 68)}` +
    routing("AudioIn/External/M0", "1", "AudioOut/Main", "Master", "") +
    mixer(ids, volume, clamp(stem.pan, -1, 1), !stem.mute, 93, "", 0, stem.solo === true) +
    `<MainSequencer>${sequencer(ids, 2, audioClip(stem, name, colour, project.sampleRate, tempo))}</MainSequencer>` +
    `<FreezeSequencer>${sequencer(ids, 1, "")}</FreezeSequencer>` +
    `${deviceChain(devices)}</DeviceChain><IsTuned Value="true"/></AudioTrack>`
  );
}

function mainTrack(project: DawProject, tempo: number, ids: Ids): string {
  const tempoTarget = ids();
  const tempoModulation = ids();
  const signatureTarget = ids();
  const envelopes =
    `<Envelopes>` +
    `<AutomationEnvelope Id="0"><EnvelopeTarget><PointeeId Value="${signatureTarget}"/></EnvelopeTarget><Automation><Events>` +
    `<EnumEvent Id="0" Time="-63072000" Value="${FOUR_FOUR}"/></Events>${TRANSFORM_VIEW}</Automation></AutomationEnvelope>` +
    `<AutomationEnvelope Id="1"><EnvelopeTarget><PointeeId Value="${tempoTarget}"/></EnvelopeTarget><Automation><Events>` +
    `<FloatEvent Id="0" Time="-63072000" Value="${num(tempo)}"/></Events>${TRANSFORM_VIEW}</Automation></AutomationEnvelope>` +
    `</Envelopes>`;
  const transport =
    `<Tempo><LomId Value="0"/><Manual Value="${num(tempo)}"/><MidiControllerRange><Min Value="60"/><Max Value="200"/></MidiControllerRange>` +
    `${target("AutomationTarget", tempoTarget)}${target("ModulationTarget", tempoModulation)}</Tempo>` +
    `<TimeSignature><LomId Value="0"/><Manual Value="${FOUR_FOUR}"/>${target("AutomationTarget", signatureTarget)}` +
    `<MidiControllerRange><Min Value="0"/><Max Value="494"/></MidiControllerRange></TimeSignature>` +
    param("GlobalGrooveAmount", 0, 0, 131.25, ids) +
    param("CrossFade", 0, -1, 1, ids) +
    `<TempoAutomationViewBottom Value="60"/><TempoAutomationViewTop Value="200"/>`;
  const master = project.master;
  const { volume, extraDb } = fader(master?.gainDb ?? 0);
  const devices = chainDevices(master?.chain, master?.chain ? extraDb : 0, ids);
  return (
    `<MainTrack SelectedToolPanel="7" SelectedTransformationName="" SelectedGeneratorName="">` +
    trackHeader("Main", "", 6, envelopes) +
    `<DeviceChain>${automationLanes(1, 4, 85)}` +
    routing("AudioIn/External/S0", "1/2", "AudioOut/External/S0", "Ext. Out", "1/2") +
    mixer(ids, volume, 0, true, 103, transport, 4) +
    `<FreezeSequencer><AudioSequencer Id="0">${sequencer(ids, 1, "")}</AudioSequencer></FreezeSequencer>` +
    `${deviceChain(devices)}</DeviceChain></MainTrack>`
  );
}

function preHearTrack(ids: Ids): string {
  return (
    `<PreHearTrack SelectedToolPanel="7" SelectedTransformationName="" SelectedGeneratorName="">` +
    trackHeader("0-Main", "", -1) +
    `<DeviceChain>${automationLanes(0, 0, 85)}` +
    routing("AudioIn/External/S0", "1/2", "AudioOut/External/S0", "Ext. Out", "1/2") +
    mixer(ids, 0.5012149811, 0, true, 74) +
    `${deviceChain("")}</DeviceChain></PreHearTrack>`
  );
}

function scenes(tempo: number): string {
  let out = "";
  for (let i = 0; i < SCENES; i++)
    out +=
      `<Scene Id="${i}"><FollowAction><FollowTime Value="4"/><IsLinked Value="true"/><LoopIterations Value="1"/><FollowActionA Value="4"/>` +
      `<FollowActionB Value="0"/><FollowChanceA Value="100"/><FollowChanceB Value="0"/><JumpIndexA Value="0"/><JumpIndexB Value="0"/>` +
      `<FollowActionEnabled Value="false"/></FollowAction><Name Value=""/><Annotation Value=""/><Color Value="-1"/><Tempo Value="${num(tempo)}"/>` +
      `<IsTempoEnabled Value="false"/><TimeSignatureId Value="${FOUR_FOUR}"/><IsTimeSignatureEnabled Value="false"/><LomId Value="0"/><ClipSlotsListWrapper LomId="0"/></Scene>`;
  return `<Scenes>${out}</Scenes>`;
}

function footer(loopLength: number): string {
  const lane = (id: number, type: number, size: number, minimized: boolean) =>
    `<MidiEditorLaneModel Id="${id}"><Type Value="${type}"/><Size Value="${size}"/><IsMinimized Value="${minimized}"/></MidiEditorLaneModel>`;
  return (
    `<Transport><PhaseNudgeTempo Value="10"/><LoopOn Value="false"/><LoopStart Value="0"/><LoopLength Value="${num(loopLength)}"/><LoopIsSongStart Value="false"/>` +
    `<CurrentTime Value="0"/><PunchIn Value="false"/><PunchOut Value="false"/><MetronomeTickDuration Value="0"/><DrawMode Value="false"/></Transport>` +
    `<SessionScrollPos X="0" Y="0"/><SelectedBreakpointValue Value="0"/><SignalModulations/><GlobalQuantisation Value="4"/><AutoQuantisation Value="0"/>` +
    `<Grid><FixedNumerator Value="1"/><FixedDenominator Value="16"/><GridIntervalPixel Value="20"/><Ntoles Value="2"/><SnapToGrid Value="true"/><Fixed Value="false"/></Grid>` +
    `<ScaleInformation><Root Value="0"/><Name Value="0"/></ScaleInformation><InKey Value="false"/><SmpteFormat Value="0"/>` +
    `<TimeSelection><AnchorTime Value="0"/><OtherTime Value="0"/></TimeSelection>` +
    `<SequencerNavigator><BeatTimeHelper><CurrentZoom Value="0.25"/></BeatTimeHelper><ScrollerPos X="0" Y="0"/><ClientSize X="828" Y="227"/></SequencerNavigator>` +
    `<IsContentSplitterOpen Value="true"/><IsExpressionSplitterOpen Value="true"/>` +
    `<ExpressionLanes>${lane(0, 5, 41, true)}${lane(1, 0, 41, false)}${lane(2, 1, 41, false)}${lane(3, 2, 41, true)}${lane(4, 3, 41, true)}</ExpressionLanes>` +
    `<ContentLanes>${lane(0, 2, 41, false)}${lane(2, 3, 25, true)}${lane(1, 4, 25, true)}</ContentLanes>` +
    `<ViewStateFxSlotCount Value="4"/><ViewStateSessionMixerVolumeSectionHeight Value="120"/><ViewStateArrangerMixerVolumeSectionHeight Value="120"/>` +
    `<ShouldSceneTempoAndTimeSignatureBeVisible Value="false"/><WaveformVerticalZoomFactor Value="1"/><IsWaveformVerticalZoomActive Value="true"/>` +
    `<Locators><Locators/></Locators>` +
    `<DetailClipKeyMidis/><TracksListWrapper LomId="0"/><VisibleTracksListWrapper LomId="0"/><ReturnTracksListWrapper LomId="0"/><ScenesListWrapper LomId="0"/>` +
    `<CuePointsListWrapper LomId="0"/><SelectedDocumentViewInMainWindow Value="0"/><Annotation Value=""/><SoloOrPflSavedValue Value="true"/><SoloInPlace Value="true"/>` +
    `<CrossfadeCurve Value="2"/><LatencyCompensation Value="2"/><HighlightedTrackIndex Value="0"/>` +
    `<GroovePool><LomId Value="0"/><Grooves/><DefaultGrooveId Value="-1"/><GroovesListWrapper LomId="0"/></GroovePool>` +
    `<AutomationMode Value="false"/><SnapAutomationToGrid Value="true"/><ArrangementOverdub Value="false"/><ColorSequenceIndex Value="0"/>` +
    `<AutoColorPickerForPlayerAndGroupTracks><NextColorIndex Value="0"/></AutoColorPickerForPlayerAndGroupTracks>` +
    `<AutoColorPickerForReturnAndMainTracks><NextColorIndex Value="0"/></AutoColorPickerForReturnAndMainTracks><ViewData Value="{}"/>` +
    `<ResetNonautomatedMidiControllersOnClipStarts Value="true"/><MidiFoldIn Value="false"/><MidiFoldMode Value="-99"/><MultiClipFocusMode Value="false"/>` +
    `<MultiClipLoopBarHeight Value="0"/><MidiPrelisten Value="false"/><LinkedTrackGroups/><NoteSpellingPreference Value="0"/>` +
    `<AccidentalSpellingPreference Value="3"/><PreferFlatRootNote Value="false"/><UseWarperLegacyHiQMode Value="false"/>` +
    `<VideoWindowRect Top="-2147483648" Left="-2147483648" Bottom="-2147483648" Right="-2147483648"/><ShowVideoWindow Value="true"/><TuningSystems/>` +
    `<TrackHeaderWidth Value="93"/><ViewStateMainWindowClipDetailOpen Value="false"/><ViewStateMainWindowHiddenOtherDocViewTypeClipDetailOpen Value="false"/>` +
    `<ViewStateMainWindowHiddenOtherDocViewTypeDeviceDetailOpen Value="false"/><ViewStateMainWindowDeviceDetailOpen Value="false"/>` +
    `<ViewStateSecondWindowClipDetailOpen Value="false"/><ViewStateSecondWindowDeviceDetailOpen Value="true"/>` +
    `<ViewStates><MixerInArrangement Value="1"/><ArrangerMixerIO Value="0"/><ArrangerMixerSends Value="0"/><ArrangerMixerReturns Value="0"/>` +
    `<ArrangerMixerVolume Value="1"/><ArrangerMixerTrackOptions Value="0"/><ArrangerMixerCrossFade Value="0"/><ArrangerMixerTrackPerformanceImpactMeter Value="0"/>` +
    `<MixerInSession Value="1"/><SessionIO Value="1"/><SessionSends Value="1"/><SessionReturns Value="1"/><SessionVolume Value="1"/><SessionTrackOptions Value="0"/>` +
    `<SessionCrossFade Value="0"/><SessionTrackPerformanceImpactMeter Value="0"/><SessionShowOverView Value="0"/>` +
    `<ArrangerIO Value="0"/><ArrangerReturns Value="0"/><ArrangerVolume Value="1"/><ArrangerTrackOptions Value="0"/><ArrangerShowOverView Value="1"/></ViewStates>`
  );
}

export function abletonSetXml(project: DawProject): string {
  const tempo = clamp(project.tempo ?? DEFAULT_TEMPO, 20, 999);
  let next = 1;
  const ids: Ids = () => next++;
  const tracks = project.stems.map((stem, i) => audioTrack(stem, i, project, tempo, ids)).join("");
  const main = mainTrack(project, tempo, ids);
  const preHear = preHearTrack(ids);
  const beats = (project.frames / project.sampleRate) * (tempo / 60);
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<Ableton MajorVersion="5" MinorVersion="12.0_12300" SchemaChangeCount="1" Creator="Ableton Live 12.0" Revision="">` +
    `<LiveSet><NextPointeeId Value="${next}"/><OverwriteProtectionNumber Value="3075"/><LomId Value="0"/><LomIdView Value="0"/>` +
    `<Tracks>${tracks}</Tracks>${main}${preHear}<SendsPre/>${scenes(tempo)}${footer(Math.max(4, Math.ceil(beats / 4) * 4))}` +
    `</LiveSet></Ableton>\n`
  );
}

export function abletonSet(project: DawProject): Uint8Array {
  return gzipSync(new TextEncoder().encode(abletonSetXml(project)));
}
