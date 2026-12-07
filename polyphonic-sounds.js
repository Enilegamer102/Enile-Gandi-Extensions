class Extension {
    constructor(runtime) {
        this.runtime = runtime;
        this.activeSounds = new Map();   // target.id -> Set of { source, gain, panner, finish, soundName }
        this.bufferCache = new Map();    // assetId -> Promise<AudioBuffer>
        this.effectStates = new Map();   // fxKey -> { distortion, echo, flange, chorus, pitchShift, eq, reverb, tremolo }
        this.liveFxNodes = new Map();    // fxKey -> built Web Audio node references
        this.echoUnits = new Map();      // fxKey -> Set of per-sound echo units (so volume can sit AFTER the echo)
        this.activeTails = new Map();    // target.id -> Set of entries whose source ended but whose echo tail is still sounding
        this.lfoBufferCache = new WeakMap(); // AudioContext -> { pitch, chorus } looping control buffers

        // Tunable constants for the Roblox-style modulation effects
        this.fxConst = {
            flangeMaxOffsetSec: 0.04,   // Roblox docs: flange Depth is a fraction of a 40 ms max offset
            flangeMinDelaySec: 0.0002,  // tiny floor so the comb never collapses to exactly 0 delay
            pitchGrainSec: 0.05,        // sweep window of the dual-tap pitch shifter
            distortionMaxGain: 1000,    // drive gain cap (60 dB) so Level = 1 is a square-ish fuzz instead of infinite gain
            pitchBufLen: 4096,          // samples in the looping ramp/window control buffer
            chorusBaseDelaysSec: [0.020, 0.025, 0.030], // three voices
            chorusMaxModSec: 0.012,     // modulation amplitude at Depth = 1
            chorusBufLen: 4096
        };

        if (runtime && runtime.on) {
            runtime.on('PROJECT_START', () => this._resetAllEffectsAndTeardown());
            runtime.on('PROJECT_STOP_ALL', () => {
                this._stopAll(true);
                this._resetAllEffectsAndTeardown();
            });
            runtime.on('targetWasRemoved', (target) => {
                if (target) {
                    this._stopTarget(target.id, true);
                    this._killTails(target.id);
                    this._cleanupTargetFx(`clone:${target.id}`);
                }
            });
        }
    }

    getInfo() {
        const iconSvg = 'data:image/svg+xml;charset=utf-8,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 24 24%22 height=%2224px%22 width=%2224px%22 fill=%22%23ffffff%22%3E%3Cpath d=%22M7.55,19.38Q6.53,18.35 6.53,16.9t1.03-2.47t2.47-1.03q0.57,0 1.08,0.17t0.92,0.51V3.6h5.44V6.87H13.53V16.9q0,1.45-1.03,2.47T10.03,20.4T7.55,19.38Z%22/%3E%3C/svg%3E';

        return {
            id: 'polyphonicSounds',
            name: 'Polyphonic & Clone Sounds',
            color1: '#ff6680',
            color2: '#e64d66',
            iconURI: iconSvg,
            blockIconURI: iconSvg,
            blocks: [
                {
                    blockType: 'label',
                    text: 'Polyphonic Audio Playback'
                },
                {
                    opcode: 'playSoundPolyWithOptions',
                    blockType: 'command',
                    text: 'play sound [SOUND] with volume [VOL]% speed [PITCH] pan [PAN] loop [LOOP]',
                    arguments: {
                        SOUND: { type: 'string', menu: 'soundsMenu' },
                        VOL: { type: 'number', defaultValue: 100 },
                        PITCH: { type: 'number', defaultValue: 1 },
                        PAN: { type: 'number', defaultValue: 0 },
                        LOOP: { type: 'string', menu: 'loopMenu', defaultValue: 'off' }
                    }
                },
                {
                    opcode: 'playSoundPolyUntilDone',
                    blockType: 'command',
                    text: 'play sound [SOUND] until done with volume [VOL]% speed [PITCH] pan [PAN]',
                    arguments: {
                        SOUND: { type: 'string', menu: 'soundsMenu' },
                        VOL: { type: 'number', defaultValue: 100 },
                        PITCH: { type: 'number', defaultValue: 1 },
                        PAN: { type: 'number', defaultValue: 0 }
                    }
                },
                {
                    blockType: 'label',
                    text: 'Dynamic Sound Modifiers'
                },
                {
                    opcode: 'setSoundProperty',
                    blockType: 'command',
                    text: 'set sound [SOUND] [PROPERTY] to [VALUE] in this clone',
                    arguments: {
                        SOUND: { type: 'string', menu: 'soundsMenu' },
                        PROPERTY: { type: 'string', menu: 'propertyMenu', defaultValue: 'volume' },
                        VALUE: { type: 'number', defaultValue: 100 }
                    }
                },
                {
                    blockType: 'label',
                    text: 'SFX Modifiers'
                },
                {
                    opcode: 'setDistortion',
                    blockType: 'command',
                    text: 'set distortion [STATE] level [LEVEL] (0-1) mix [MIX]% for sound [TARGET_SOUND] in [SCOPE]',
                    arguments: {
                        STATE: { type: 'string', menu: 'toggleMenu', defaultValue: 'on' },
                        LEVEL: { type: 'number', defaultValue: 0.75 },
                        MIX: { type: 'number', defaultValue: 100 },
                        TARGET_SOUND: { type: 'string', menu: 'targetSoundsMenu', defaultValue: '__ALL__' },
                        SCOPE: { type: 'string', menu: 'scopeMenu', defaultValue: 'this clone' }
                    }
                },
                {
                    opcode: 'setEcho',
                    blockType: 'command',
                    text: 'set echo [STATE] delay [DELAY]s dry [DRY_LEVEL]dB feedback [FEEDBACK] wet [WET_LEVEL]dB for sound [TARGET_SOUND] in [SCOPE]',
                    arguments: {
                        STATE: { type: 'string', menu: 'toggleMenu', defaultValue: 'on' },
                        DELAY: { type: 'number', defaultValue: 1 },
                        DRY_LEVEL: { type: 'number', defaultValue: 0 },
                        FEEDBACK: { type: 'number', defaultValue: 0.5 },
                        WET_LEVEL: { type: 'number', defaultValue: 0 },
                        TARGET_SOUND: { type: 'string', menu: 'targetSoundsMenu', defaultValue: '__ALL__' },
                        SCOPE: { type: 'string', menu: 'scopeMenu', defaultValue: 'this clone' }
                    }
                },
                {
                    opcode: 'setFlange',
                    blockType: 'command',
                    text: 'set flange [STATE] depth [DEPTH] mix [MIX] rate [RATE]Hz for sound [TARGET_SOUND] in [SCOPE]',
                    arguments: {
                        STATE: { type: 'string', menu: 'toggleMenu', defaultValue: 'on' },
                        DEPTH: { type: 'number', defaultValue: 0.45 },
                        MIX: { type: 'number', defaultValue: 0.85 },
                        RATE: { type: 'number', defaultValue: 5 },
                        TARGET_SOUND: { type: 'string', menu: 'targetSoundsMenu', defaultValue: '__ALL__' },
                        SCOPE: { type: 'string', menu: 'scopeMenu', defaultValue: 'this clone' }
                    }
                },
                {
                    opcode: 'setChorus',
                    blockType: 'command',
                    text: 'set chorus [STATE] depth [DEPTH] mix [MIX] rate [RATE]Hz for sound [TARGET_SOUND] in [SCOPE]',
                    arguments: {
                        STATE: { type: 'string', menu: 'toggleMenu', defaultValue: 'on' },
                        DEPTH: { type: 'number', defaultValue: 0.15 },
                        MIX: { type: 'number', defaultValue: 0.5 },
                        RATE: { type: 'number', defaultValue: 0.5 },
                        TARGET_SOUND: { type: 'string', menu: 'targetSoundsMenu', defaultValue: '__ALL__' },
                        SCOPE: { type: 'string', menu: 'scopeMenu', defaultValue: 'this clone' }
                    }
                },
                {
                    opcode: 'setPitchShift',
                    blockType: 'command',
                    text: 'set pitch shift [STATE] octave [OCTAVE] (0.5-2) mix [MIX]% for sound [TARGET_SOUND] in [SCOPE]',
                    arguments: {
                        STATE: { type: 'string', menu: 'toggleMenu', defaultValue: 'on' },
                        OCTAVE: { type: 'number', defaultValue: 1.25 },
                        MIX: { type: 'number', defaultValue: 100 },
                        TARGET_SOUND: { type: 'string', menu: 'targetSoundsMenu', defaultValue: '__ALL__' },
                        SCOPE: { type: 'string', menu: 'scopeMenu', defaultValue: 'this clone' }
                    }
                },
                {
                    opcode: 'setEq',
                    blockType: 'command',
                    text: 'set equalizer [STATE] low [LOW_GAIN]dB mid [MID_GAIN]dB high [HIGH_GAIN]dB for sound [TARGET_SOUND] in [SCOPE]',
                    arguments: {
                        STATE: { type: 'string', menu: 'toggleMenu', defaultValue: 'on' },
                        LOW_GAIN: { type: 'number', defaultValue: 0 },
                        MID_GAIN: { type: 'number', defaultValue: 0 },
                        HIGH_GAIN: { type: 'number', defaultValue: 0 },
                        TARGET_SOUND: { type: 'string', menu: 'targetSoundsMenu', defaultValue: '__ALL__' },
                        SCOPE: { type: 'string', menu: 'scopeMenu', defaultValue: 'this clone' }
                    }
                },
                {
                    opcode: 'setReverb',
                    blockType: 'command',
                    text: 'set reverb [STATE] decay [DECAY_TIME]s density [DENSITY] diffusion [DIFFUSION] dry [DRY_LEVEL]dB wet [WET_LEVEL]dB for sound [TARGET_SOUND] in [SCOPE]',
                    arguments: {
                        STATE: { type: 'string', menu: 'toggleMenu', defaultValue: 'on' },
                        DECAY_TIME: { type: 'number', defaultValue: 1.5 },
                        DENSITY: { type: 'number', defaultValue: 1 },
                        DIFFUSION: { type: 'number', defaultValue: 1 },
                        DRY_LEVEL: { type: 'number', defaultValue: -6 },
                        WET_LEVEL: { type: 'number', defaultValue: 0 },
                        TARGET_SOUND: { type: 'string', menu: 'targetSoundsMenu', defaultValue: '__ALL__' },
                        SCOPE: { type: 'string', menu: 'scopeMenu', defaultValue: 'this clone' }
                    }
                },
                {
                    opcode: 'setTremolo',
                    blockType: 'command',
                    text: 'set tremolo [STATE] depth [DEPTH] duty [DUTY] freq [FREQUENCY]Hz for sound [TARGET_SOUND] in [SCOPE]',
                    arguments: {
                        STATE: { type: 'string', menu: 'toggleMenu', defaultValue: 'on' },
                        DEPTH: { type: 'number', defaultValue: 1 },
                        DUTY: { type: 'number', defaultValue: 0.5 },
                        FREQUENCY: { type: 'number', defaultValue: 5 },
                        TARGET_SOUND: { type: 'string', menu: 'targetSoundsMenu', defaultValue: '__ALL__' },
                        SCOPE: { type: 'string', menu: 'scopeMenu', defaultValue: 'this clone' }
                    }
                },
                {
                    blockType: 'label',
                    text: 'SFX State & Reset'
                },
                {
                    opcode: 'isEffectEnabled',
                    blockType: 'boolean',
                    text: '[EFFECT] enabled for sound [TARGET_SOUND] in [SCOPE]?',
                    arguments: {
                        EFFECT: { type: 'string', menu: 'effectMenu', defaultValue: 'distortion' },
                        TARGET_SOUND: { type: 'string', menu: 'targetSoundsMenu', defaultValue: '__ALL__' },
                        SCOPE: { type: 'string', menu: 'scopeMenu', defaultValue: 'this clone' }
                    }
                },
                {
                    opcode: 'resetEffect',
                    blockType: 'command',
                    text: 'reset [RESET_EFFECT] effect to base values for sound [TARGET_SOUND] in [SCOPE]',
                    arguments: {
                        RESET_EFFECT: { type: 'string', menu: 'resetEffectMenu', defaultValue: 'all' },
                        TARGET_SOUND: { type: 'string', menu: 'targetSoundsMenu', defaultValue: '__ALL__' },
                        SCOPE: { type: 'string', menu: 'scopeMenu', defaultValue: 'this clone' }
                    }
                },
                {
                    opcode: 'getSfxValue',
                    blockType: 'reporter',
                    text: 'sfx [EFFECT] [READ_PROP] for sound [TARGET_SOUND] in [SCOPE]',
                    arguments: {
                        EFFECT: { type: 'string', menu: 'effectMenu', defaultValue: 'distortion' },
                        READ_PROP: { type: 'string', menu: 'readPropMenu', defaultValue: 'enabled' },
                        TARGET_SOUND: { type: 'string', menu: 'targetSoundsMenu', defaultValue: '__ALL__' },
                        SCOPE: { type: 'string', menu: 'scopeMenu', defaultValue: 'this clone' }
                    }
                },
                {
                    blockType: 'label',
                    text: 'Clone Sound Management'
                },
                {
                    opcode: 'stopCloneSounds',
                    blockType: 'command',
                    text: 'stop all sounds in this clone'
                },
                {
                    opcode: 'stopSpecificSound',
                    blockType: 'command',
                    text: 'stop sound [SOUND] in this clone',
                    arguments: {
                        SOUND: { type: 'string', menu: 'soundsMenu' }
                    }
                }
            ],
            menus: {
                soundsMenu: {
                    acceptReporters: true,
                    items: '_getSoundsMenu'
                },
                targetSoundsMenu: {
                    acceptReporters: true,
                    items: '_getTargetSoundsMenu'
                },
                loopMenu: {
                    items: [
                        { text: 'off', value: 'off' },
                        { text: 'on', value: 'on' }
                    ]
                },
                propertyMenu: {
                    items: [
                        { text: 'volume (%)', value: 'volume' },
                        { text: 'speed (x)', value: 'pitch' },
                        { text: 'pan (-100 to 100)', value: 'pan' }
                    ]
                },
                toggleMenu: {
                    acceptReporters: true,
                    items: [
                        { text: 'on', value: 'on' },
                        { text: 'off', value: 'off' }
                    ]
                },
                scopeMenu: {
                    items: [
                        { text: 'this clone', value: 'this clone' },
                        { text: 'whole sprite', value: 'whole sprite' }
                    ]
                },
                effectMenu: {
                    items: [
                        { text: 'distortion', value: 'distortion' },
                        { text: 'echo', value: 'echo' },
                        { text: 'flange', value: 'flange' },
                        { text: 'chorus', value: 'chorus' },
                        { text: 'pitch shift', value: 'pitchShift' },
                        { text: 'equalizer', value: 'eq' },
                        { text: 'reverb', value: 'reverb' },
                        { text: 'tremolo', value: 'tremolo' }
                    ]
                },
                resetEffectMenu: {
                    items: [
                        { text: 'all', value: 'all' },
                        { text: 'distortion', value: 'distortion' },
                        { text: 'echo', value: 'echo' },
                        { text: 'flange', value: 'flange' },
                        { text: 'chorus', value: 'chorus' },
                        { text: 'pitch shift', value: 'pitchShift' },
                        { text: 'equalizer', value: 'eq' },
                        { text: 'reverb', value: 'reverb' },
                        { text: 'tremolo', value: 'tremolo' }
                    ]
                },
                readPropMenu: {
                    items: [
                        { text: 'enabled', value: 'enabled' },
                        { text: 'level', value: 'level' },
                        { text: 'delay', value: 'delay' },
                        { text: 'dryLevel', value: 'dryLevel' },
                        { text: 'feedback', value: 'feedback' },
                        { text: 'wetLevel', value: 'wetLevel' },
                        { text: 'depth', value: 'depth' },
                        { text: 'rate', value: 'rate' },
                        { text: 'octave', value: 'octave' },
                        { text: 'lowGain', value: 'lowGain' },
                        { text: 'midGain', value: 'midGain' },
                        { text: 'highGain', value: 'highGain' },
                        { text: 'decayTime', value: 'decayTime' },
                        { text: 'density', value: 'density' },
                        { text: 'diffusion', value: 'diffusion' },
                        { text: 'duty', value: 'duty' },
                        { text: 'frequency', value: 'frequency' },
                        { text: 'mix', value: 'mix' }
                    ]
                }
            }
        };
    }

    /* ---------- Menu & Scope Helpers ---------- */

    _getSoundsMenu() {
        const target = this.runtime.getEditingTarget() || this.runtime.getTargetForStage();
        if (target && target.sprite && target.sprite.sounds && target.sprite.sounds.length > 0) {
            return target.sprite.sounds.map(s => ({ text: s.name, value: s.name }));
        }
        return [{ text: '', value: '' }];
    }

    _getTargetSoundsMenu() {
        const items = [{ text: 'all sounds', value: '__ALL__' }];
        const target = this.runtime.getEditingTarget() || this.runtime.getTargetForStage();
        if (target && target.sprite && target.sprite.sounds && target.sprite.sounds.length > 0) {
            target.sprite.sounds.forEach((s) => {
                items.push({ text: s.name, value: s.name });
            });
        }
        return items;
    }

    _createDefaultEffects() {
        return {
            distortion: { enabled: false, level: 0.75, mix: 100 },
            echo: { enabled: false, delay: 1, dryLevel: 0, feedback: 0.5, wetLevel: 0 },
            flange: { enabled: false, depth: 0.45, mix: 0.85, rate: 5 },
            chorus: { enabled: false, depth: 0.15, mix: 0.5, rate: 0.5 },
            pitchShift: { enabled: false, octave: 1.25, mix: 100 },
            eq: { enabled: false, lowGain: 0, midGain: 0, highGain: 0 },
            reverb: { enabled: false, decayTime: 1.5, density: 1, diffusion: 1, dryLevel: -6, wetLevel: 0 },
            tremolo: { enabled: false, depth: 1, duty: 0.5, frequency: 5 }
        };
    }

    _turnOffAllEffectsInState(state) {
        if (!state) return;
        Object.keys(state).forEach((key) => {
            if (state[key] && typeof state[key].enabled === 'boolean') {
                state[key].enabled = false;
            }
        });
    }

    _resetAllEffectsAndTeardown() {
        this.effectStates.forEach((state, fxKey) => {
            this._turnOffAllEffectsInState(state);
            this._syncLiveFx(fxKey);
        });
        this._teardownAllFx();
        this._killAllTails();
        this.effectStates.clear();
    }

    _parseToggleState(stateArg) {
        if (typeof stateArg === 'boolean') return stateArg;
        const normalized = String(stateArg ?? '').trim().toLowerCase();
        return normalized === 'on' || normalized === 'true' || normalized === '1';
    }

    _clampPlaybackSpeed(val) {
        const num = Number(val);
        if (Number.isNaN(num)) return 1;
        return Math.max(0.05, Math.min(8, num));
    }

    _getScopePrefix(target, scopeArg) {
        if (!target) return 'global';
        if (String(scopeArg) === 'whole sprite' && target.sprite) {
            return `sprite:${target.sprite.id}`;
        }
        return `clone:${target.id}`;
    }

    _normalizeSoundKey(soundArg) {
        const raw = String(soundArg ?? '__ALL__').trim();
        if (!raw || raw === '__ALL__' || raw.toLowerCase() === 'all sounds') {
            return '__ALL__';
        }
        return `sound:${raw}`;
    }

    _getFxKey(target, scopeArg, soundArg) {
        const scopePrefix = this._getScopePrefix(target, scopeArg);
        const soundKey = this._normalizeSoundKey(soundArg);
        return `${scopePrefix}:${soundKey}`;
    }

    _getEffectState(fxKey) {
        if (!this.effectStates.has(fxKey)) {
            this.effectStates.set(fxKey, this._createDefaultEffects());
        }
        return this.effectStates.get(fxKey);
    }

    _resolveReadState(target, scopeArg, soundArg) {
        const scopePrefix = this._getScopePrefix(target, scopeArg);
        const soundKey = this._normalizeSoundKey(soundArg);
        const exactKey = `${scopePrefix}:${soundKey}`;

        if (this.effectStates.has(exactKey)) {
            return this.effectStates.get(exactKey);
        }

        if (soundKey !== '__ALL__') {
            const scopeAllKey = `${scopePrefix}:__ALL__`;
            if (this.effectStates.has(scopeAllKey)) {
                return this.effectStates.get(scopeAllKey);
            }
        }

        return this._getEffectState(exactKey);
    }

    _applyCombinedEffect(effectName, updates, soundArg, scopeArg, util) {
        if (!util || !util.target) return;
        const fxKey = this._getFxKey(util.target, scopeArg, soundArg);
        const state = this._getEffectState(fxKey);
        const eff = state[effectName];
        if (!eff) return;

        Object.entries(updates).forEach(([key, rawVal]) => {
            if (key === 'enabled') {
                eff.enabled = this._parseToggleState(rawVal);
            } else {
                const num = Number(rawVal);
                if (!Number.isNaN(num)) {
                    eff[key] = num;
                }
            }
        });

        this._syncLiveFx(fxKey);
    }

    // Roblox DistortionSoundEffect: Level 0..1, 0 = no distortion at all. Roblox describes it as overdriving
    // old audio gear: clipping plus a general fuzziness. Modelled as input drive gain = 1 / (1 - Level)
    // feeding a hard clipper at +/-1: Level 0 -> x1 (clean), 0.5 -> x2 (+6 dB), 0.75 -> x4 (+12 dB),
    // 0.9 -> x10, approaching a square wave as Level -> 1. The clipper is a 2-point identity curve; a
    // WaveShaper clamps anything beyond +/-1 to the curve ends, which is exactly a hard clip.
    _distortionDriveGain(level) {
        const lv = this._clampNum(level, 0, 1, 0.75);
        if (lv <= 0) return 1;
        return Math.min(this.fxConst.distortionMaxGain, 1 / (1 - lv));
    }

    // Roblox TremoloSoundEffect: Depth (0..1), Duty (0..1), Frequency (0.1..20 Hz)
    _makeTremoloWaveCurve(length, depth, duty) {
        const d = Math.max(0, Math.min(1, Number.isNaN(Number(depth)) ? 1 : Number(depth)));
        const activeRatio = Math.max(0.01, Math.min(0.99, Number.isNaN(Number(duty)) ? 0.5 : Number(duty)));
        const minGain = 1 - d;
        const curve = new Float32Array(length);

        for (let i = 0; i < length; i++) {
            const phase = i / length;
            let osc;
            if (phase < activeRatio) {
                const t = phase / activeRatio;
                osc = 0.5 * (1 - Math.cos(Math.PI * t));
            } else {
                const t = (phase - activeRatio) / (1 - activeRatio);
                osc = 0.5 * (1 + Math.cos(Math.PI * t));
            }
            curve[i] = minGain + (1 - minGain) * osc;
        }
        return curve;
    }

    // Roblox ReverbSoundEffect impulse: DecayTime (0.1..20s), Density (0..1), Diffusion (0..1)
    _makeReverbImpulse(audioContext, decayTime, density, diffusion) {
        const decay = Math.max(0.1, Math.min(20, Number.isNaN(Number(decayTime)) ? 1.5 : Number(decayTime)));
        const dens = Math.max(0, Math.min(1, Number.isNaN(Number(density)) ? 1 : Number(density)));
        const diff = Math.max(0, Math.min(1, Number.isNaN(Number(diffusion)) ? 1 : Number(diffusion)));

        const sampleRate = audioContext.sampleRate || 44100;
        const length = Math.max(1, Math.floor(sampleRate * Math.min(decay, 12)));
        const impulse = audioContext.createBuffer(2, length, sampleRate);

        const stepInterval = Math.max(1, Math.floor((1 - diff * 0.92) * 180) + 1);
        const keepProbability = 0.15 + dens * 0.85;

        let seed = Math.floor(decay * 1000 + dens * 997 + diff * 499) || 1;
        const nextRand = () => {
            seed = (seed * 1664525 + 1013904223) >>> 0;
            return (seed / 4294967296) * 2 - 1;
        };

        for (let ch = 0; ch < 2; ch++) {
            const data = impulse.getChannelData(ch);
            for (let i = 0; i < length; i += stepInterval) {
                if (Math.abs(nextRand()) <= keepProbability) {
                    const progress = i / length;
                    const env = Math.pow(1 - progress, 1.5 + (1 - diff) * 1.5) * Math.exp(-progress * 3.2);
                    const val = nextRand() * env;
                    for (let k = 0; k < stepInterval && (i + k) < length; k++) {
                        data[i + k] = diff > 0.5 ? val * (1 - (k / stepInterval) * 0.35) : (k === 0 ? val : 0);
                    }
                }
            }
        }
        return impulse;
    }

    _clampNum(val, min, max, fallback) {
        const n = Number(val);
        if (val === '' || val === null || val === undefined || Number.isNaN(n)) return fallback;
        return Math.max(min, Math.min(max, n));
    }

    // Looping control buffer for the pitch shifter. Channels:
    //   0 = ramp A (0..1 phase), 1 = ramp B (phase + 0.5), 2 = Hann window A, 3 = Hann window B.
    // Played with loop=true; playbackRate sets the cycle frequency. Both taps stay phase-locked
    // and the two windows always sum to exactly 1 (constant-gain crossfade).
    _getPitchCycleBuffer(audioContext) {
        let entry = this.lfoBufferCache.get(audioContext);
        if (!entry) { entry = {}; this.lfoBufferCache.set(audioContext, entry); }
        if (entry.pitch) return entry.pitch;

        const len = this.fxConst.pitchBufLen;
        const buf = audioContext.createBuffer(4, len, audioContext.sampleRate);
        const rampA = buf.getChannelData(0);
        const rampB = buf.getChannelData(1);
        const winA = buf.getChannelData(2);
        const winB = buf.getChannelData(3);
        for (let i = 0; i < len; i++) {
            const pA = i / len;
            const pB = (pA + 0.5) % 1;
            rampA[i] = pA;
            rampB[i] = pB;
            winA[i] = Math.pow(Math.sin(Math.PI * pA), 2);
            winB[i] = Math.pow(Math.sin(Math.PI * pB), 2);
        }
        entry.pitch = buf;
        return buf;
    }

    // Three sine LFOs 120 degrees apart (one per chorus voice).
    _getChorusLfoBuffer(audioContext) {
        let entry = this.lfoBufferCache.get(audioContext);
        if (!entry) { entry = {}; this.lfoBufferCache.set(audioContext, entry); }
        if (entry.chorus) return entry.chorus;

        const len = this.fxConst.chorusBufLen;
        const buf = audioContext.createBuffer(3, len, audioContext.sampleRate);
        for (let v = 0; v < 3; v++) {
            const data = buf.getChannelData(v);
            for (let i = 0; i < len; i++) {
                data[i] = Math.sin(2 * Math.PI * (i / len + v / 3));
            }
        }
        entry.chorus = buf;
        return buf;
    }

    /* ---------- Per-sound echo (sits BEFORE the volume gain) ---------- */

    // Roblox EchoSoundEffect: Delay 0.01..5 s, Feedback 0..1, DryLevel / WetLevel -80..10 dB.
    // Each playing sound gets its own echo unit. The sound's volume gain is placed AFTER the echo, so a
    // volume change scales the dry sound and every echo (including the tail still in the delay line)
    // immediately, instead of only affecting what has not entered the echo yet.
    _createEchoUnit(audioContext, fxKey) {
        const input = audioContext.createGain();
        const output = audioContext.createGain();
        const dry = audioContext.createGain();
        const delay = audioContext.createDelay(5.5);
        const feedback = audioContext.createGain();
        const wet = audioContext.createGain();

        input.connect(dry);
        dry.connect(output);
        input.connect(delay);
        delay.connect(feedback);
        feedback.connect(delay);
        delay.connect(wet);
        wet.connect(output);

        const unit = { fxKey, audioContext, input, output, dry, delay, feedback, wet };
        if (!this.echoUnits.has(fxKey)) this.echoUnits.set(fxKey, new Set());
        this.echoUnits.get(fxKey).add(unit);
        this._syncEchoUnit(unit, true);
        return unit;
    }

    _syncEchoUnit(unit, immediate = false) {
        const e = this._getEffectState(unit.fxKey).echo;
        const now = unit.audioContext.currentTime;
        const ramp = (param, value) => {
            if (immediate) param.value = value;
            else param.setTargetAtTime(value, now, 0.015);
        };
        const delaySec = this._clampNum(e.delay, 0.01, 5, 1);
        const fb = this._clampNum(e.feedback, 0, 1, 0.5);
        const dryGain = this._dbToGain(this._clampRobloxDb(e.dryLevel));
        const wetGain = this._dbToGain(this._clampRobloxDb(e.wetLevel));
        ramp(unit.delay.delayTime, delaySec);
        ramp(unit.feedback.gain, e.enabled ? fb : 0);
        ramp(unit.wet.gain, e.enabled ? wetGain : 0);
        ramp(unit.dry.gain, e.enabled ? dryGain : 1);
    }

    _syncEchoUnits(fxKey) {
        const units = this.echoUnits.get(fxKey);
        if (!units) return;
        units.forEach((unit) => this._syncEchoUnit(unit, false));
    }

    _removeEchoUnit(unit) {
        [unit.input, unit.dry, unit.delay, unit.feedback, unit.wet, unit.output].forEach((node) => {
            try { node.disconnect(); } catch (e) { /* ignore */ }
        });
        const set = this.echoUnits.get(unit.fxKey);
        if (set) {
            set.delete(unit);
            if (set.size === 0) this.echoUnits.delete(unit.fxKey);
        }
    }

    // Seconds until the echo of a finished sound has decayed below about -70 dB (capped at 60 s).
    _echoTailSeconds(entry) {
        let total = 0;
        (entry.echoUnits || []).forEach((unit) => {
            const e = this._getEffectState(unit.fxKey).echo;
            const delaySec = this._clampNum(e.delay, 0.01, 5, 1);
            const fb = this._clampNum(e.feedback, 0, 1, 0.5);
            const wetOn = e.enabled && this._dbToGain(this._clampRobloxDb(e.wetLevel)) > 0;
            if (!wetOn) return;
            const repeats = fb < 0.001 ? 1 : (fb >= 0.999 ? 60 : Math.ceil(Math.log(0.0003) / Math.log(fb)) + 1);
            total += delaySec * repeats;
        });
        return Math.min(60, total);
    }

    _disposeEntry(entry) {
        try { entry.gain.disconnect(); } catch (e) { /* ignore */ }
        try { entry.panner.disconnect(); } catch (e) { /* ignore */ }
        (entry.echoUnits || []).forEach((unit) => this._removeEchoUnit(unit));
        entry.echoUnits = [];
    }

    // The source has finished but its echoes are still ringing: keep the entry (and its volume/pan
    // controls) alive until the tail fades out.
    _beginTail(cloneId, entry) {
        const seconds = this._echoTailSeconds(entry);
        if (seconds <= 0) {
            this._disposeEntry(entry);
            return;
        }
        if (!this.activeTails.has(cloneId)) this.activeTails.set(cloneId, new Set());
        this.activeTails.get(cloneId).add(entry);
        entry.tailTimer = setTimeout(() => this._endTail(cloneId, entry), seconds * 1000 + 100);
    }

    _endTail(cloneId, entry) {
        clearTimeout(entry.tailTimer);
        const set = this.activeTails.get(cloneId);
        if (set) {
            set.delete(entry);
            if (set.size === 0) this.activeTails.delete(cloneId);
        }
        this._disposeEntry(entry);
    }

    _killTails(cloneId) {
        const set = this.activeTails.get(cloneId);
        if (!set) return;
        Array.from(set).forEach((entry) => this._endTail(cloneId, entry));
    }

    _killAllTails() {
        Array.from(this.activeTails.keys()).forEach((id) => this._killTails(id));
    }

    _clampRobloxDb(val) {
        const num = Number(val);
        if (Number.isNaN(num)) return 0;
        return Math.max(-80, Math.min(10, num));
    }

    _dbToGain(db) {
        if (db <= -80) return 0;
        return Math.pow(10, db / 20);
    }

    _syncLiveFx(fxKey, immediate = false) {
        this._syncEchoUnits(fxKey);
        const live = this.liveFxNodes.get(fxKey);
        if (!live) return;
        const state = this._getEffectState(fxKey);
        const ctx = live.audioContext;
        const now = ctx.currentTime;
        // Smooth parameter changes on a live chain; snap instantly when the chain was just built
        // so freshly built (disabled) stages never leak a 15 ms burst of their default gain.
        const ramp = (param, value) => {
            if (immediate) param.value = value;
            else param.setTargetAtTime(value, now, 0.015);
        };

        // Distortion (Roblox Level 0..1)
        const d = state.distortion;
        const distLevel = this._clampNum(d.level, 0, 1, 0.75);
        const distMix = this._clampNum(d.mix, 0, 100, 100) / 100;
        const distActive = d.enabled && distLevel > 0;
        ramp(live.distortionDrive.gain, distActive ? this._distortionDriveGain(distLevel) : 1);
        ramp(live.distortionWet.gain, distActive ? distMix : 0);
        ramp(live.distortionDry.gain, distActive ? (1 - distMix) : 1);

        // Flange (Roblox: Depth 0.01..1 = fraction of a 40 ms max offset, Mix 0..1 = level of the
        // delayed copy added on top of the original, Rate 0..20 Hz). The delayed copy sweeps
        // between ~0 and Depth*40 ms with a sine LFO; no feedback loop (a feedback cycle would force
        // Web Audio's minimum delay up to 128 samples and wreck the short sweep).
        const f = state.flange;
        const flRate = this._clampNum(f.rate, 0, 20, 5);
        const flDepth = this._clampNum(f.depth, 0.01, 1, 0.45);
        const flMix = this._clampNum(f.mix, 0, 1, 0.85);
        const flSpan = flDepth * this.fxConst.flangeMaxOffsetSec;
        ramp(live.flangeLfo.frequency, flRate);
        ramp(live.flangeDelay.delayTime, this.fxConst.flangeMinDelaySec + flSpan / 2);
        ramp(live.flangeDepthGain.gain, flSpan / 2);
        ramp(live.flangeWet.gain, f.enabled ? flMix : 0);
        ramp(live.flangeDry.gain, 1);

        // Chorus (Roblox: Depth 0..1, Mix 0..1, Rate 0..20 Hz). Three slightly detuned delayed copies
        // (20/25/30 ms base delay) with LFOs 120 degrees apart, added on top of the original.
        const ch = state.chorus;
        const chRate = this._clampNum(ch.rate, 0, 20, 0.5);
        const chDepth = this._clampNum(ch.depth, 0, 1, 0.15);
        const chMix = this._clampNum(ch.mix, 0, 1, 0.5);
        const chSpan = chDepth * this.fxConst.chorusMaxModSec;
        ramp(live.chorusLfoSource.playbackRate, chRate * this.fxConst.chorusBufLen / ctx.sampleRate);
        for (let v = 0; v < 3; v++) {
            ramp(live[`chorusDelay${v}`].delayTime, this.fxConst.chorusBaseDelaysSec[v]);
            ramp(live[`chorusDepth${v}`].gain, chSpan);
            ramp(live[`chorusVoice${v}`].gain, ch.enabled ? chMix * 0.5 : 0);
        }
        ramp(live.chorusDry.gain, 1);

        // Pitch Shift (Roblox PitchShiftSoundEffect.Octave 0.5..2 = frequency multiplier, duration unchanged).
        // Two delay taps whose delay ramps linearly (so the read head moves at `ratio` x real time),
        // crossfaded with complementary Hann windows. Up: delay falls W -> 0, down: delay rises 0 -> W,
        // cycle frequency = |ratio - 1| / W.
        const ps = state.pitchShift;
        const ratio = this._clampNum(ps.octave, 0.5, 2, 1.25);
        const grain = this.fxConst.pitchGrainSec;
        const goingUp = ratio >= 1;
        const cycleHz = Math.abs(1 - ratio) / grain;
        ramp(live.pitchCycleSource.playbackRate, Math.max(0.0001, cycleHz * this.fxConst.pitchBufLen / ctx.sampleRate));
        ramp(live.pitchDelayA.delayTime, goingUp ? grain : 0);
        ramp(live.pitchDelayB.delayTime, goingUp ? grain : 0);
        ramp(live.pitchSwingGainA.gain, goingUp ? -grain : grain);
        ramp(live.pitchSwingGainB.gain, goingUp ? -grain : grain);

        const psMix = this._clampNum(ps.mix, 0, 100, 100) / 100;
        const psActive = ps.enabled && Math.abs(ratio - 1) > 0.0001;
        ramp(live.pitchWet.gain, psActive ? psMix : 0);
        ramp(live.pitchDry.gain, psActive ? 1 - psMix : 1);
        // Delay the dry path by the taps' average delay so partial mixes don't comb-filter.
        ramp(live.pitchDryDelay.delayTime, psActive ? grain / 2 : 0);

        // Equalizer (Roblox LowGain / MidGain / HighGain in [-80..10] dB)
        const eq = state.eq;
        ramp(live.eqLow.gain, eq.enabled ? this._clampRobloxDb(eq.lowGain) : 0);
        ramp(live.eqMid.gain, eq.enabled ? this._clampRobloxDb(eq.midGain) : 0);
        ramp(live.eqHigh.gain, eq.enabled ? this._clampRobloxDb(eq.highGain) : 0);

        // Reverb (Roblox DecayTime 0.1..20, Density 0..1, Diffusion 0..1, DryLevel/WetLevel -80..10 dB)
        const rev = state.reverb;
        const revDecay = Math.max(0.1, Math.min(20, Number.isNaN(Number(rev.decayTime)) ? 1.5 : Number(rev.decayTime)));
        const revDensity = Math.max(0, Math.min(1, Number.isNaN(Number(rev.density)) ? 1 : Number(rev.density)));
        const revDiffusion = Math.max(0, Math.min(1, Number.isNaN(Number(rev.diffusion)) ? 1 : Number(rev.diffusion)));
        const revDryGain = this._dbToGain(this._clampRobloxDb(rev.dryLevel));
        const revWetGain = this._dbToGain(this._clampRobloxDb(rev.wetLevel));

        const impulseSig = `${revDecay}|${revDensity}|${revDiffusion}`;
        if (live.reverbSignature !== impulseSig) {
            live.reverbConvolver.buffer = this._makeReverbImpulse(ctx, revDecay, revDensity, revDiffusion);
            live.reverbSignature = impulseSig;
        }
        ramp(live.reverbDry.gain, rev.enabled ? revDryGain : 1);
        ramp(live.reverbWet.gain, rev.enabled ? revWetGain : 0);

        // Tremolo (Roblox Depth 0..1, Duty 0..1, Frequency 0.1..20 Hz)
        const tr = state.tremolo;
        const trDepth = Math.max(0, Math.min(1, Number.isNaN(Number(tr.depth)) ? 1 : Number(tr.depth)));
        const trDuty = Math.max(0, Math.min(1, Number.isNaN(Number(tr.duty)) ? 0.5 : Number(tr.duty)));
        const trFreq = Math.max(0.1, Math.min(20, Number.isNaN(Number(tr.frequency)) ? 5 : Number(tr.frequency)));

        const tremSig = `${trDepth}|${trDuty}`;
        if (live.tremoloSignature !== tremSig) {
            live.tremoloShaper.curve = this._makeTremoloWaveCurve(2048, trDepth, trDuty);
            live.tremoloSignature = tremSig;
        }
        ramp(live.tremoloLfo.frequency, trFreq);
        if (tr.enabled && trDepth > 0) {
            ramp(live.tremoloBypassGain.gain, 0);
            ramp(live.tremoloModGain.gain, 1);
        } else {
            ramp(live.tremoloBypassGain.gain, 1);
            ramp(live.tremoloModGain.gain, 0);
        }
    }

    _buildFxChainForKey(fxKey, audioContext, destinationNode) {
        const existing = this.liveFxNodes.get(fxKey);
        if (existing && existing.audioContext === audioContext) {
            this._syncLiveFx(fxKey);
            return existing;
        }
        if (existing) {
            this._teardownScopeFx(fxKey);
        }

        const inputNode = audioContext.createGain();
        const outputNode = audioContext.createGain();

        // 1. Distortion stage (parallel dry/wet)
        const distIn = audioContext.createGain();
        const distOut = audioContext.createGain();
        const distortionDrive = audioContext.createGain();
        const distortionShaper = audioContext.createWaveShaper();
        distortionShaper.curve = new Float32Array([-1, 1]); // identity inside +/-1, hard clip outside
        distortionShaper.oversample = 'none';               // FMOD doesn't oversample; aliasing is part of the fuzz
        const distortionWet = audioContext.createGain();
        const distortionDry = audioContext.createGain();

        inputNode.connect(distIn);
        distIn.connect(distortionDry);
        distortionDry.connect(distOut);

        distIn.connect(distortionDrive);
        distortionDrive.connect(distortionShaper);
        distortionShaper.connect(distortionWet);
        distortionWet.connect(distOut);

        // 2. Flange stage (echo now lives per sound, before the volume gain) (delayed copy swept by a sine LFO, added to the dry signal)
        const flangeIn = audioContext.createGain();
        const flangeOut = audioContext.createGain();
        const flangeDry = audioContext.createGain();
        const flangeDelay = audioContext.createDelay(0.1);
        const flangeLfo = audioContext.createOscillator();
        flangeLfo.type = 'sine';
        const flangeDepthGain = audioContext.createGain();
        const flangeWet = audioContext.createGain();

        distOut.connect(flangeIn);
        flangeIn.connect(flangeDry);
        flangeDry.connect(flangeOut);

        flangeLfo.connect(flangeDepthGain);
        flangeDepthGain.connect(flangeDelay.delayTime);
        flangeIn.connect(flangeDelay);
        flangeDelay.connect(flangeWet);
        flangeWet.connect(flangeOut);

        // 3. Chorus stage (3 detuned voices, LFOs 120 degrees apart, added to the dry signal)
        const chorusIn = audioContext.createGain();
        const chorusOut = audioContext.createGain();
        const chorusDry = audioContext.createGain();
        const chorusLfoSource = audioContext.createBufferSource();
        chorusLfoSource.buffer = this._getChorusLfoBuffer(audioContext);
        chorusLfoSource.loop = true;
        const chorusLfoSplit = audioContext.createChannelSplitter(3);
        chorusLfoSource.connect(chorusLfoSplit);

        flangeOut.connect(chorusIn);
        chorusIn.connect(chorusDry);
        chorusDry.connect(chorusOut);

        const chorusNodes = {};
        for (let v = 0; v < 3; v++) {
            const delay = audioContext.createDelay(0.1);
            const depthGain = audioContext.createGain();
            const voiceGain = audioContext.createGain();
            chorusLfoSplit.connect(depthGain, v);
            depthGain.connect(delay.delayTime);
            chorusIn.connect(delay);
            delay.connect(voiceGain);
            voiceGain.connect(chorusOut);
            chorusNodes[`chorusDelay${v}`] = delay;
            chorusNodes[`chorusDepth${v}`] = depthGain;
            chorusNodes[`chorusVoice${v}`] = voiceGain;
        }

        // 4. Pitch Shift stage (dual-tap sawtooth-ramped delay, Hann-windowed crossfade)
        const pitchIn = audioContext.createGain();
        const pitchOut = audioContext.createGain();
        const pitchDry = audioContext.createGain();
        const pitchDryDelay = audioContext.createDelay(0.1);
        const pitchWet = audioContext.createGain();

        const pitchCycleSource = audioContext.createBufferSource();
        pitchCycleSource.buffer = this._getPitchCycleBuffer(audioContext);
        pitchCycleSource.loop = true;
        const pitchCycleSplit = audioContext.createChannelSplitter(4);
        pitchCycleSource.connect(pitchCycleSplit);

        const pitchDelayA = audioContext.createDelay(0.1);
        const pitchSwingGainA = audioContext.createGain();
        const pitchGainA = audioContext.createGain();
        pitchGainA.gain.value = 0;

        const pitchDelayB = audioContext.createDelay(0.1);
        const pitchSwingGainB = audioContext.createGain();
        const pitchGainB = audioContext.createGain();
        pitchGainB.gain.value = 0;

        chorusOut.connect(pitchIn);
        pitchIn.connect(pitchDry);
        pitchDry.connect(pitchDryDelay);
        pitchDryDelay.connect(pitchOut);

        // ramp A/B -> swing gain -> tap delay time
        pitchCycleSplit.connect(pitchSwingGainA, 0);
        pitchSwingGainA.connect(pitchDelayA.delayTime);
        pitchCycleSplit.connect(pitchSwingGainB, 1);
        pitchSwingGainB.connect(pitchDelayB.delayTime);

        // window A/B -> tap gain
        pitchCycleSplit.connect(pitchGainA.gain, 2);
        pitchCycleSplit.connect(pitchGainB.gain, 3);

        pitchIn.connect(pitchDelayA);
        pitchDelayA.connect(pitchGainA);
        pitchGainA.connect(pitchWet);

        pitchIn.connect(pitchDelayB);
        pitchDelayB.connect(pitchGainB);
        pitchGainB.connect(pitchWet);

        pitchWet.connect(pitchOut);

        // 5. Equalizer stage (Roblox LowGain <=400Hz, MidGain 400-4000Hz, HighGain >=4000Hz)
        const eqLow = audioContext.createBiquadFilter();
        eqLow.type = 'lowshelf';
        eqLow.frequency.value = 400;

        const eqMid = audioContext.createBiquadFilter();
        eqMid.type = 'peaking';
        eqMid.frequency.value = 1265;
        eqMid.Q.value = 0.7;

        const eqHigh = audioContext.createBiquadFilter();
        eqHigh.type = 'highshelf';
        eqHigh.frequency.value = 4000;

        pitchOut.connect(eqLow);
        eqLow.connect(eqMid);
        eqMid.connect(eqHigh);

        // 6. Reverb stage (Roblox DecayTime, Density, Diffusion, DryLevel, WetLevel)
        const reverbIn = audioContext.createGain();
        const reverbOut = audioContext.createGain();
        const reverbDry = audioContext.createGain();
        const reverbConvolver = audioContext.createConvolver();
        const reverbWet = audioContext.createGain();

        eqHigh.connect(reverbIn);
        reverbIn.connect(reverbDry);
        reverbDry.connect(reverbOut);

        reverbIn.connect(reverbConvolver);
        reverbConvolver.connect(reverbWet);
        reverbWet.connect(reverbOut);

        // 7. Tremolo stage (Roblox Depth, Duty, Frequency)
        const tremoloBypassGain = audioContext.createGain();
        const tremoloModGain = audioContext.createGain();
        const tremoloLfo = audioContext.createOscillator();
        tremoloLfo.type = 'sine';
        const tremoloShaper = audioContext.createWaveShaper();

        reverbOut.connect(tremoloBypassGain);
        tremoloBypassGain.connect(outputNode);

        reverbOut.connect(tremoloModGain);
        tremoloModGain.connect(outputNode);

        tremoloLfo.connect(tremoloShaper);
        tremoloShaper.connect(tremoloModGain.gain);

        outputNode.connect(destinationNode);
        flangeLfo.start(0);
        chorusLfoSource.start(0);
        pitchCycleSource.start(0);
        tremoloLfo.start(0);

        const bundle = {
            audioContext,
            inputNode,
            outputNode,
            distortionDrive,
            distortionShaper,
            distortionWet,
            distortionDry,
            flangeLfo,
            flangeDelay,
            flangeDepthGain,
            flangeWet,
            flangeDry,
            chorusLfoSource,
            chorusLfoSplit,
            chorusDry,
            chorusIn,
            chorusOut,
            ...chorusNodes,
            pitchCycleSource,
            pitchCycleSplit,
            pitchSwingGainA,
            pitchDelayA,
            pitchGainA,
            pitchSwingGainB,
            pitchDelayB,
            pitchGainB,
            pitchWet,
            pitchDry,
            pitchDryDelay,
            eqLow,
            eqMid,
            eqHigh,
            reverbIn,
            reverbOut,
            reverbDry,
            reverbConvolver,
            reverbWet,
            reverbSignature: '',
            tremoloBypassGain,
            tremoloModGain,
            tremoloLfo,
            tremoloShaper,
            tremoloSignature: ''
        };

        this.liveFxNodes.set(fxKey, bundle);
        this._syncLiveFx(fxKey, true);
        return bundle;
    }

    _teardownScopeFx(fxKey) {
        const bundle = this.liveFxNodes.get(fxKey);
        if (!bundle) return;
        try { bundle.flangeLfo.stop(); } catch (e) { /* already stopped */ }
        try { bundle.chorusLfoSource.stop(); } catch (e) { /* already stopped */ }
        try { bundle.pitchCycleSource.stop(); } catch (e) { /* already stopped */ }
        try { bundle.tremoloLfo.stop(); } catch (e) { /* already stopped */ }
        Object.values(bundle).forEach((node) => {
            if (node && typeof node.disconnect === 'function') {
                try { node.disconnect(); } catch (e) { /* ignore */ }
            }
        });
        this.liveFxNodes.delete(fxKey);
    }

    _cleanupTargetFx(scopePrefix) {
        const prefixWithColon = `${scopePrefix}:`;
        Array.from(this.effectStates.keys()).forEach((key) => {
            if (key.startsWith(prefixWithColon)) {
                this.effectStates.delete(key);
            }
        });
        Array.from(this.liveFxNodes.keys()).forEach((key) => {
            if (key.startsWith(prefixWithColon)) {
                this._teardownScopeFx(key);
            }
        });
    }

    _teardownAllFx() {
        Array.from(this.liveFxNodes.keys()).forEach((key) => this._teardownScopeFx(key));
    }

    _hasAnyEnabledFx(fxKey) {
        const state = this._getEffectState(fxKey);
        return Boolean(
            state.distortion.enabled ||
            state.flange.enabled ||
            state.chorus.enabled ||
            state.pitchShift.enabled ||
            state.eq.enabled ||
            state.reverb.enabled ||
            state.tremolo.enabled
        );
    }

    /* ---------- Blocks ---------- */

    playSoundPolyWithOptions(args, util) {
        this._startSound(args, util, () => {}).catch(() => {});
    }

    playSoundPolyUntilDone(args, util) {
        return new Promise((resolve) => {
            this._startSound(args, util, resolve).catch(() => resolve());
        });
    }

    setSoundProperty(args, util) {
        if (!util.target) return;
        const cloneId = util.target.id;
        // Include sounds whose source has ended but whose echo tail is still sounding.
        const entries = [
            ...(this.activeSounds.get(cloneId) || []),
            ...(this.activeTails.get(cloneId) || [])
        ];
        if (entries.length === 0) return;

        const targetSoundName = String(args.SOUND);
        const property = String(args.PROPERTY);
        const rawValue = Number(args.VALUE);

        entries.forEach((entry) => {
            if (entry.soundName === targetSoundName) {
                try {
                    if (property === 'volume') {
                        const vol = Math.max(0, Math.min(200, Number.isNaN(rawValue) ? 100 : rawValue)) / 100;
                        entry.gain.gain.value = vol;
                    } else if (property === 'pitch') {
                        entry.source.playbackRate.value = this._clampPlaybackSpeed(rawValue);
                    } else if (property === 'pan') {
                        const panVal = Math.max(-100, Math.min(100, Number.isNaN(rawValue) ? 0 : rawValue)) / 100;
                        if (entry.panner && entry.panner.pan) {
                            entry.panner.pan.value = panVal;
                        }
                    }
                } catch (e) { /* ignore modification errors */ }
            }
        });
    }

    setDistortion(args, util) {
        this._applyCombinedEffect('distortion', {
            enabled: args.STATE,
            level: args.LEVEL,
            mix: args.MIX
        }, args.TARGET_SOUND, args.SCOPE, util);
    }

    setEcho(args, util) {
        this._applyCombinedEffect('echo', {
            enabled: args.STATE,
            delay: args.DELAY,
            dryLevel: args.DRY_LEVEL,
            feedback: args.FEEDBACK,
            wetLevel: args.WET_LEVEL
        }, args.TARGET_SOUND, args.SCOPE, util);
    }

    setFlange(args, util) {
        this._applyCombinedEffect('flange', {
            enabled: args.STATE,
            depth: args.DEPTH,
            mix: args.MIX,
            rate: args.RATE
        }, args.TARGET_SOUND, args.SCOPE, util);
    }

    setChorus(args, util) {
        this._applyCombinedEffect('chorus', {
            enabled: args.STATE,
            depth: args.DEPTH,
            mix: args.MIX,
            rate: args.RATE
        }, args.TARGET_SOUND, args.SCOPE, util);
    }

    setPitchShift(args, util) {
        this._applyCombinedEffect('pitchShift', {
            enabled: args.STATE,
            octave: args.OCTAVE,
            mix: args.MIX
        }, args.TARGET_SOUND, args.SCOPE, util);
    }

    setEq(args, util) {
        this._applyCombinedEffect('eq', {
            enabled: args.STATE,
            lowGain: args.LOW_GAIN,
            midGain: args.MID_GAIN,
            highGain: args.HIGH_GAIN
        }, args.TARGET_SOUND, args.SCOPE, util);
    }

    setReverb(args, util) {
        this._applyCombinedEffect('reverb', {
            enabled: args.STATE,
            decayTime: args.DECAY_TIME,
            density: args.DENSITY,
            diffusion: args.DIFFUSION,
            dryLevel: args.DRY_LEVEL,
            wetLevel: args.WET_LEVEL
        }, args.TARGET_SOUND, args.SCOPE, util);
    }

    setTremolo(args, util) {
        this._applyCombinedEffect('tremolo', {
            enabled: args.STATE,
            depth: args.DEPTH,
            duty: args.DUTY,
            frequency: args.FREQUENCY
        }, args.TARGET_SOUND, args.SCOPE, util);
    }

    isEffectEnabled(args, util) {
        const target = (util && util.target) || this.runtime.getEditingTarget() || this.runtime.getTargetForStage();
        const effectName = String(args.EFFECT);
        const state = this._resolveReadState(target, args.SCOPE, args.TARGET_SOUND);
        const eff = state[effectName];
        return Boolean(eff && eff.enabled);
    }

    resetEffect(args, util) {
        if (!util || !util.target) return;
        const targetEffect = String(args.RESET_EFFECT);
        const fxKey = this._getFxKey(util.target, args.SCOPE, args.TARGET_SOUND);
        const state = this._getEffectState(fxKey);
        const defaults = this._createDefaultEffects();

        if (targetEffect === 'all') {
            this.effectStates.set(fxKey, defaults);
            this._turnOffAllEffectsInState(this.effectStates.get(fxKey));
        } else if (defaults[targetEffect]) {
            state[targetEffect] = { ...defaults[targetEffect], enabled: false };
        }
        this._syncLiveFx(fxKey);
    }

    getSfxValue(args, util) {
        const target = (util && util.target) || this.runtime.getEditingTarget() || this.runtime.getTargetForStage();
        const effectKey = String(args.EFFECT);
        const propKey = String(args.READ_PROP);
        const state = this._resolveReadState(target, args.SCOPE, args.TARGET_SOUND);
        const eff = state[effectKey];
        if (!eff) return 0;

        if (propKey === 'enabled') {
            return eff.enabled ? 'on' : 'off';
        }
        return Object.prototype.hasOwnProperty.call(eff, propKey) ? eff[propKey] : 0;
    }

    stopCloneSounds(args, util) {
        if (util.target) this._stopTarget(util.target.id);
    }

    stopSpecificSound(args, util) {
        if (!util.target) return;
        const cloneId = util.target.id;
        const set = this.activeSounds.get(cloneId);
        if (!set) return;

        const targetSoundName = String(args.SOUND);
        Array.from(set).forEach((entry) => {
            if (entry.soundName === targetSoundName) {
                try { entry.source.stop(); } catch (e) { /* already stopped */ }
                set.delete(entry);
                entry.finish();
            }
        });
        if (set.size === 0) this.activeSounds.delete(cloneId);
    }

    /* ---------- Internals ---------- */

    _findSound(target, soundArg) {
        const sounds = target.sprite && target.sprite.sounds;
        if (!sounds || sounds.length === 0) return null;

        const byName = sounds.find(s => s.name === String(soundArg));
        if (byName) return byName;

        const index = Number(soundArg);
        if (!isNaN(index) && index >= 1) {
            return sounds[Math.round(index) - 1] || null;
        }
        return null;
    }

    _getBuffer(target, soundEntry, audioContext) {
        try {
            const bank = target.sprite && target.sprite.soundBank;
            const player = bank && bank.soundPlayers && bank.soundPlayers[soundEntry.soundId];
            if (player && player.buffer) {
                return Promise.resolve(player.buffer);
            }
        } catch (e) { /* fall through */ }

        const key = soundEntry.assetId || soundEntry.soundId || soundEntry.name;
        if (this.bufferCache.has(key)) return this.bufferCache.get(key);

        const asset = soundEntry.asset;
        if (!asset || !asset.data) {
            return Promise.reject(new Error('Sound has no asset data'));
        }
        const d = asset.data;
        const copy = d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength);

        const promise = new Promise((resolve, reject) => {
            audioContext.decodeAudioData(copy, resolve, reject);
        });
        this.bufferCache.set(key, promise);
        promise.catch(() => this.bufferCache.delete(key));
        return promise;
    }

    _startSound(args, util, onEndedCallback) {
        return new Promise((resolveInner) => {
            try {
                const target = util.target;
                const audioEngine = this.runtime.audioEngine;
                if (!target || !audioEngine || !audioEngine.audioContext) {
                    onEndedCallback();
                    resolveInner();
                    return;
                }

                const soundEntry = this._findSound(target, args.SOUND);
                if (!soundEntry) {
                    onEndedCallback();
                    resolveInner();
                    return;
                }

                const volume = Math.max(0, Math.min(200, Number(args.VOL) || 0)) / 100;
                const speed = this._clampPlaybackSpeed(args.PITCH);
                const pan = Math.max(-100, Math.min(100, Number(args.PAN) || 0)) / 100;
                const isLooping = String(args.LOOP) === 'on';

                const audioContext = audioEngine.audioContext;
                const cloneId = target.id;
                const soundName = soundEntry.name;

                this._getBuffer(target, soundEntry, audioContext).then((buffer) => {
                    if (audioContext.state === 'suspended') {
                        audioContext.resume();
                    }

                    const source = audioContext.createBufferSource();
                    source.buffer = buffer;
                    source.playbackRate.value = speed;
                    source.loop = isLooping;

                    const gain = audioContext.createGain();
                    gain.gain.value = volume;

                    const panner = audioContext.createStereoPanner();
                    panner.pan.value = pan;

                    const finalDest = audioEngine.inputNode || audioContext.destination;
                    const spritePrefix = target.sprite ? `sprite:${target.sprite.id}` : `clone:${cloneId}`;
                    const clonePrefix = `clone:${cloneId}`;

                    const candidateKeys = [
                        `${spritePrefix}:__ALL__`,
                        `${spritePrefix}:sound:${soundName}`,
                        `${clonePrefix}:__ALL__`,
                        `${clonePrefix}:sound:${soundName}`
                    ];

                    let chainTail = finalDest;
                    for (let i = candidateKeys.length - 1; i >= 0; i--) {
                        const key = candidateKeys[i];
                        if (this._hasAnyEnabledFx(key)) {
                            const fxChain = this._buildFxChainForKey(key, audioContext, chainTail);
                            chainTail = fxChain.inputNode;
                        }
                    }

                    // Per-sound echo comes BEFORE the volume gain so volume changes also scale the echoes.
                    const echoUnits = [];
                    candidateKeys.forEach((key) => {
                        const st = this.effectStates.get(key);
                        if (st && st.echo.enabled) {
                            echoUnits.push(this._createEchoUnit(audioContext, key));
                        }
                    });

                    let signal = source;
                    echoUnits.forEach((unit) => {
                        signal.connect(unit.input);
                        signal = unit.output;
                    });
                    signal.connect(gain);
                    gain.connect(panner);
                    panner.connect(chainTail);

                    const entry = {
                        source,
                        gain,
                        panner,
                        echoUnits,
                        finish: () => {
                            onEndedCallback();
                        },
                        soundName
                    };

                    if (!this.activeSounds.has(cloneId)) {
                        this.activeSounds.set(cloneId, new Set());
                    }
                    this.activeSounds.get(cloneId).add(entry);

                    source.onended = () => {
                        const set = this.activeSounds.get(cloneId);
                        if (set) {
                            set.delete(entry);
                            if (set.size === 0) this.activeSounds.delete(cloneId);
                        }
                        try { source.disconnect(); } catch (e) { /* ignore */ }
                        if (entry.echoUnits.length > 0 && !entry.killed) {
                            this._beginTail(cloneId, entry);
                        } else {
                            this._disposeEntry(entry);
                        }
                        onEndedCallback();
                    };

                    source.start(0);
                    resolveInner();

                    if (isLooping) {
                        onEndedCallback();
                    }
                }).catch((err) => {
                    console.warn('[Polyphonic Sounds] Could not play sound:', err);
                    onEndedCallback();
                    resolveInner();
                });
            } catch (err) {
                console.warn('[Polyphonic Sounds] Error:', err);
                onEndedCallback();
                resolveInner();
            }
        });
    }

    // killTail = true also cuts any echo tail immediately (used when the project stops / a clone is removed).
    _stopTarget(cloneId, killTail = false) {
        const set = this.activeSounds.get(cloneId);
        if (!set) return;
        Array.from(set).forEach((entry) => {
            try { entry.source.stop(); } catch (e) { /* already stopped */ }
            if (killTail) {
                entry.killed = true;
                this._disposeEntry(entry);
            }
            entry.finish();
        });
        this.activeSounds.delete(cloneId);
    }

    _stopAll(killTail = false) {
        Array.from(this.activeSounds.keys()).forEach(id => this._stopTarget(id, killTail));
    }
}

window.tempExt = {
    Extension: Extension,
    info: {
        name: 'polyphonicSounds.name',
        description: 'polyphonicSounds.description',
        extensionId: 'polyphonicSounds',
        iconURL: 'data:image/svg+xml;charset=utf-8,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 24 24%22 height=%2224px%22 width=%2224px%22 fill=%22%23e3e3e3%22%3E%3Cpath d=%22M7.55,19.38Q6.53,18.35 6.53,16.9t1.03-2.47t2.47-1.03q0.57,0 1.08,0.17t0.92,0.51V3.6h5.44V6.87H13.53V16.9q0,1.45-1.03,2.47T10.03,20.4T7.55,19.38Z%22/%3E%3C/svg%3E',
        insetIconURL: 'data:image/svg+xml;charset=utf-8,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 24 24%22 height=%2224px%22 width=%2224px%22 fill=%22%23e3e3e3%22%3E%3Cpath d=%22M7.55,19.38Q6.53,18.35 6.53,16.9t1.03-2.47t2.47-1.03q0.57,0 1.08,0.17t0.92,0.51V3.6h5.44V6.87H13.53V16.9q0,1.45-1.03,2.47T10.03,20.4T7.55,19.38Z%22/%3E%3C/svg%3E',
        featured: true,
        disabled: false,
        collaborator: ''
    },
    l10n: {
        en: {
            'polyphonicSounds.name': 'Polyphonic & Clone Sounds',
            'polyphonicSounds.description': 'Play overlapping sounds with volume, Roblox-style speed/octave pitch shift/distortion/echo/flange/chorus/EQ/reverb/tremolo, pan, loop controls, and inline SFX modifier blocks.'
        }
    }
};
