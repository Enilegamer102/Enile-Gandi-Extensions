class Extension {
    constructor(runtime) {
        this.runtime = runtime;
        this.activeSounds = new Map();   // target.id -> Set of { source, gain, panner, finish, soundName }
        this.bufferCache = new Map();    // assetId -> Promise<AudioBuffer>
        this.effectStates = new Map();   // fxKey -> { distortion, echo, flange, pitchShift, eq, reverb, tremolo }
        this.liveFxNodes = new Map();    // fxKey -> built Web Audio node references

        if (runtime && runtime.on) {
            runtime.on('PROJECT_START', () => this._resetAllEffectsAndTeardown());
            runtime.on('PROJECT_STOP_ALL', () => {
                this._stopAll();
                this._resetAllEffectsAndTeardown();
            });
            runtime.on('targetWasRemoved', (target) => {
                if (target) {
                    this._stopTarget(target.id);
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
                    text: 'SFX Control (Distortion / Echo / Flange / Pitch Shift / EQ / Reverb / Tremolo)'
                },
                {
                    opcode: 'setEffectEnabled',
                    blockType: 'command',
                    text: 'set [EFFECT] [STATE] for sound [TARGET_SOUND] in [SCOPE]',
                    arguments: {
                        EFFECT: { type: 'string', menu: 'toggleEffectMenu', defaultValue: 'distortion' },
                        STATE: { type: 'string', menu: 'toggleMenu', defaultValue: 'on' },
                        TARGET_SOUND: { type: 'string', menu: 'targetSoundsMenu', defaultValue: '__ALL__' },
                        SCOPE: { type: 'string', menu: 'scopeMenu', defaultValue: 'this clone' }
                    }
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
                    blockType: 'label',
                    text: 'SFX Properties'
                },
                {
                    opcode: 'setDistortionProperty',
                    blockType: 'command',
                    text: 'set distortion [DIST_PROP] to [VALUE] for sound [TARGET_SOUND] in [SCOPE]',
                    arguments: {
                        DIST_PROP: { type: 'string', menu: 'distortionPropMenu', defaultValue: 'level' },
                        VALUE: { type: 'number', defaultValue: 0.5 },
                        TARGET_SOUND: { type: 'string', menu: 'targetSoundsMenu', defaultValue: '__ALL__' },
                        SCOPE: { type: 'string', menu: 'scopeMenu', defaultValue: 'this clone' }
                    }
                },
                {
                    opcode: 'setEchoProperty',
                    blockType: 'command',
                    text: 'set echo [ECHO_PROP] to [VALUE] for sound [TARGET_SOUND] in [SCOPE]',
                    arguments: {
                        ECHO_PROP: { type: 'string', menu: 'echoPropMenu', defaultValue: 'delay' },
                        VALUE: { type: 'number', defaultValue: 1 },
                        TARGET_SOUND: { type: 'string', menu: 'targetSoundsMenu', defaultValue: '__ALL__' },
                        SCOPE: { type: 'string', menu: 'scopeMenu', defaultValue: 'this clone' }
                    }
                },
                {
                    opcode: 'setFlangeProperty',
                    blockType: 'command',
                    text: 'set flange [FLANGE_PROP] to [VALUE] for sound [TARGET_SOUND] in [SCOPE]',
                    arguments: {
                        FLANGE_PROP: { type: 'string', menu: 'flangePropMenu', defaultValue: 'rate' },
                        VALUE: { type: 'number', defaultValue: 5 },
                        TARGET_SOUND: { type: 'string', menu: 'targetSoundsMenu', defaultValue: '__ALL__' },
                        SCOPE: { type: 'string', menu: 'scopeMenu', defaultValue: 'this clone' }
                    }
                },
                {
                    opcode: 'setPitchShiftProperty',
                    blockType: 'command',
                    text: 'set pitch shift [PITCH_PROP] to [VALUE] for sound [TARGET_SOUND] in [SCOPE]',
                    arguments: {
                        PITCH_PROP: { type: 'string', menu: 'pitchShiftPropMenu', defaultValue: 'octave' },
                        VALUE: { type: 'number', defaultValue: 1 },
                        TARGET_SOUND: { type: 'string', menu: 'targetSoundsMenu', defaultValue: '__ALL__' },
                        SCOPE: { type: 'string', menu: 'scopeMenu', defaultValue: 'this clone' }
                    }
                },
                {
                    opcode: 'setEqProperty',
                    blockType: 'command',
                    text: 'set equalizer [EQ_PROP] to [VALUE] for sound [TARGET_SOUND] in [SCOPE]',
                    arguments: {
                        EQ_PROP: { type: 'string', menu: 'eqPropMenu', defaultValue: 'lowGain' },
                        VALUE: { type: 'number', defaultValue: 0 },
                        TARGET_SOUND: { type: 'string', menu: 'targetSoundsMenu', defaultValue: '__ALL__' },
                        SCOPE: { type: 'string', menu: 'scopeMenu', defaultValue: 'this clone' }
                    }
                },
                {
                    opcode: 'setReverbProperty',
                    blockType: 'command',
                    text: 'set reverb [REVERB_PROP] to [VALUE] for sound [TARGET_SOUND] in [SCOPE]',
                    arguments: {
                        REVERB_PROP: { type: 'string', menu: 'reverbPropMenu', defaultValue: 'decayTime' },
                        VALUE: { type: 'number', defaultValue: 1.5 },
                        TARGET_SOUND: { type: 'string', menu: 'targetSoundsMenu', defaultValue: '__ALL__' },
                        SCOPE: { type: 'string', menu: 'scopeMenu', defaultValue: 'this clone' }
                    }
                },
                {
                    opcode: 'setTremoloProperty',
                    blockType: 'command',
                    text: 'set tremolo [TREMOLO_PROP] to [VALUE] for sound [TARGET_SOUND] in [SCOPE]',
                    arguments: {
                        TREMOLO_PROP: { type: 'string', menu: 'tremoloPropMenu', defaultValue: 'frequency' },
                        VALUE: { type: 'number', defaultValue: 5 },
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
                toggleEffectMenu: {
                    items: [
                        { text: 'all', value: 'all' },
                        { text: 'distortion', value: 'distortion' },
                        { text: 'echo', value: 'echo' },
                        { text: 'flange', value: 'flange' },
                        { text: 'pitch shift', value: 'pitchShift' },
                        { text: 'equalizer', value: 'eq' },
                        { text: 'reverb', value: 'reverb' },
                        { text: 'tremolo', value: 'tremolo' }
                    ]
                },
                effectMenu: {
                    items: [
                        { text: 'distortion', value: 'distortion' },
                        { text: 'echo', value: 'echo' },
                        { text: 'flange', value: 'flange' },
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
                        { text: 'pitch shift', value: 'pitchShift' },
                        { text: 'equalizer', value: 'eq' },
                        { text: 'reverb', value: 'reverb' },
                        { text: 'tremolo', value: 'tremolo' }
                    ]
                },
                distortionPropMenu: {
                    items: [
                        { text: 'level (0-1)', value: 'level' },
                        { text: 'mix (0-100)', value: 'mix' }
                    ]
                },
                echoPropMenu: {
                    items: [
                        { text: 'delay (0.01-5)', value: 'delay' },
                        { text: 'dryLevel (-80-10)', value: 'dryLevel' },
                        { text: 'feedback (0-1)', value: 'feedback' },
                        { text: 'wetLevel (-80-10)', value: 'wetLevel' }
                    ]
                },
                flangePropMenu: {
                    items: [
                        { text: 'depth (0.01-1)', value: 'depth' },
                        { text: 'mix (0-1)', value: 'mix' },
                        { text: 'rate (0-20)', value: 'rate' }
                    ]
                },
                pitchShiftPropMenu: {
                    items: [
                        { text: 'octave (0.25-4)', value: 'octave' },
                        { text: 'mix (0-100)', value: 'mix' }
                    ]
                },
                eqPropMenu: {
                    items: [
                        { text: 'lowGain (-80-10)', value: 'lowGain' },
                        { text: 'midGain (-80-10)', value: 'midGain' },
                        { text: 'highGain (-80-10)', value: 'highGain' }
                    ]
                },
                reverbPropMenu: {
                    items: [
                        { text: 'decayTime (0.1-20)', value: 'decayTime' },
                        { text: 'density (0-1)', value: 'density' },
                        { text: 'diffusion (0-1)', value: 'diffusion' },
                        { text: 'dryLevel (-80-10)', value: 'dryLevel' },
                        { text: 'wetLevel (-80-10)', value: 'wetLevel' }
                    ]
                },
                tremoloPropMenu: {
                    items: [
                        { text: 'depth (0-1)', value: 'depth' },
                        { text: 'duty (0-1)', value: 'duty' },
                        { text: 'frequency (0.1-20)', value: 'frequency' }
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
            distortion: { enabled: false, level: 0.5, mix: 100 },
            echo: { enabled: false, delay: 1, dryLevel: 0, feedback: 0.5, wetLevel: 0 },
            flange: { enabled: false, depth: 0.45, mix: 0.85, rate: 5 },
            pitchShift: { enabled: false, octave: 1, mix: 100 },
            eq: { enabled: false, lowGain: 0, midGain: 0, highGain: 0 },
            reverb: { enabled: false, decayTime: 1.5, density: 1, diffusion: 1, dryLevel: -6, wetLevel: 0 },
            tremolo: { enabled: false, depth: 1, duty: 0.5, frequency: 5 }
        };
    }

    _resetAllEffectsAndTeardown() {
        this._teardownAllFx();
        this.effectStates.clear();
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

    // Roblox DistortionSoundEffect-style curve: Level in [0..1], 0 = clean/no distortion, higher = fuzz/clip overdrive
    _makeDistortionCurve(level) {
        const clamped = Math.max(0, Math.min(1, Number(level) || 0));
        const samples = 44100;
        const curve = new Float32Array(samples);
        if (clamped <= 0) {
            for (let i = 0; i < samples; ++i) {
                curve[i] = (i * 2) / samples - 1;
            }
            return curve;
        }

        const drive = 1 + Math.pow(clamped, 1.55) * 48;
        const fuzzAmt = Math.pow(clamped, 1.3) * 0.14;
        for (let i = 0; i < samples; ++i) {
            const x = (i * 2) / samples - 1;
            const driven = Math.tanh(x * drive) / Math.tanh(drive);
            const fuzz = fuzzAmt * Math.sin(x * 95) * Math.min(1, Math.abs(x) * 2.5);
            curve[i] = Math.max(-1, Math.min(1, driven + fuzz));
        }
        return curve;
    }

    _makeSawtoothCurve(length) {
        const curve = new Float32Array(length);
        for (let i = 0; i < length; i++) {
            const norm = i / length;
            curve[i] = ((norm * 2) % 2) - 1;
        }
        return curve;
    }

    _makePitchShiftWindowCurve(length, phaseOffset) {
        const curve = new Float32Array(length);
        for (let i = 0; i < length; i++) {
            const phase = ((i / length) + phaseOffset) % 1;
            curve[i] = 0.5 * (1 - Math.cos(2 * Math.PI * phase));
        }
        return curve;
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

        // Lower diffusion = sparser, more discrete early reflections; higher = smoother dense tail
        const stepInterval = Math.max(1, Math.floor((1 - diff * 0.92) * 180) + 1);
        const keepProbability = 0.15 + dens * 0.85;

        // Deterministic PRNG per impulse so parameter updates stay smooth without harsh pops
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

    _clampRobloxDb(val) {
        const num = Number(val);
        if (Number.isNaN(num)) return 0;
        return Math.max(-80, Math.min(10, num));
    }

    _dbToGain(db) {
        if (db <= -80) return 0;
        return Math.pow(10, db / 20);
    }

    _syncLiveFx(fxKey) {
        const live = this.liveFxNodes.get(fxKey);
        if (!live) return;
        const state = this._getEffectState(fxKey);
        const ctx = live.audioContext;
        const now = ctx.currentTime;

        // Distortion (Roblox Level 0..1)
        const d = state.distortion;
        const distLevel = Math.max(0, Math.min(1, Number(d.level) || 0));
        live.distortionShaper.curve = this._makeDistortionCurve(distLevel);
        const distActive = d.enabled && distLevel > 0;
        live.distortionWet.gain.setTargetAtTime(distActive ? (d.mix / 100) : 0, now, 0.015);
        live.distortionDry.gain.setTargetAtTime(distActive ? (1 - d.mix / 100) : 1, now, 0.015);

        // Echo (Roblox Delay 0.01..5s, Feedback 0..1, DryLevel/WetLevel -80..10 dB)
        const e = state.echo;
        const clampedDelay = Math.max(0.01, Math.min(5.0, Number(e.delay) || 1));
        const clampedEchoFb = Math.max(0, Math.min(1.0, Number(e.feedback) || 0));
        const dryGain = this._dbToGain(this._clampRobloxDb(e.dryLevel));
        const wetGain = this._dbToGain(this._clampRobloxDb(e.wetLevel));
        live.echoDelay.delayTime.setTargetAtTime(clampedDelay, now, 0.015);
        live.echoFeedback.gain.setTargetAtTime(e.enabled ? clampedEchoFb : 0, now, 0.015);
        live.echoWet.gain.setTargetAtTime(e.enabled ? wetGain : 0, now, 0.015);
        live.echoDry.gain.setTargetAtTime(e.enabled ? dryGain : 1, now, 0.015);

        // Flange (Roblox Depth 0.01..1, Mix 0..1, Rate 0..20 Hz)
        const f = state.flange;
        const rate = Math.max(0, Math.min(20, Number(f.rate) || 0));
        const depth = Math.max(0.01, Math.min(1, Number(f.depth) || 0.45));
        const mix = Math.max(0, Math.min(1, Number(f.mix) || 0));
        const depthSec = depth * 0.04;
        live.flangeLfo.frequency.setTargetAtTime(rate, now, 0.015);
        live.flangeDepthGain.gain.setTargetAtTime(f.enabled ? depthSec : 0, now, 0.015);
        live.flangeWet.gain.setTargetAtTime(f.enabled ? mix : 0, now, 0.015);
        live.flangeDry.gain.setTargetAtTime(f.enabled ? (1 - mix * 0.5) : 1, now, 0.015);

        // Pitch Shift (Roblox PitchShiftSoundEffect.Octave multiplier: 1 = normal, 2 = +1 octave, 0.5 = -1 octave)
        const ps = state.pitchShift;
        const rawOctave = Number(ps.octave);
        const ratio = Math.max(0.25, Math.min(4, Number.isNaN(rawOctave) ? 1 : rawOctave));
        const grainSizeSec = 0.05;
        const phasorFreq = (1 - ratio) / grainSizeSec;
        const sawScale = (1 - ratio) * grainSizeSec;
        live.pitchPhasor.frequency.setTargetAtTime(Math.abs(phasorFreq) || 0.0001, now, 0.015);
        live.pitchSawGain.gain.setTargetAtTime(
            phasorFreq >= 0 ? Math.abs(sawScale) : -Math.abs(sawScale),
            now,
            0.015
        );
        live.pitchDelayA.delayTime.setTargetAtTime(grainSizeSec * 0.5, now, 0.015);
        live.pitchDelayB.delayTime.setTargetAtTime(grainSizeSec * 0.5, now, 0.015);
        const psMix = Math.max(0, Math.min(100, Number(ps.mix) || 0)) / 100;
        const activePsMix = (ps.enabled && Math.abs(ratio - 1) > 0.0001) ? psMix : 0;
        live.pitchWet.gain.setTargetAtTime(activePsMix, now, 0.015);
        live.pitchDry.gain.setTargetAtTime(1 - activePsMix, now, 0.015);

        // Equalizer (Roblox LowGain / MidGain / HighGain in [-80..10] dB)
        const eq = state.eq;
        live.eqLow.gain.setTargetAtTime(eq.enabled ? this._clampRobloxDb(eq.lowGain) : 0, now, 0.015);
        live.eqMid.gain.setTargetAtTime(eq.enabled ? this._clampRobloxDb(eq.midGain) : 0, now, 0.015);
        live.eqHigh.gain.setTargetAtTime(eq.enabled ? this._clampRobloxDb(eq.highGain) : 0, now, 0.015);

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
        live.reverbDry.gain.setTargetAtTime(rev.enabled ? revDryGain : 1, now, 0.015);
        live.reverbWet.gain.setTargetAtTime(rev.enabled ? revWetGain : 0, now, 0.015);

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
        live.tremoloLfo.frequency.setTargetAtTime(trFreq, now, 0.015);
        if (tr.enabled && trDepth > 0) {
            live.tremoloBypassGain.gain.setTargetAtTime(0, now, 0.015);
            live.tremoloModGain.gain.setTargetAtTime(1, now, 0.015);
        } else {
            live.tremoloBypassGain.gain.setTargetAtTime(1, now, 0.015);
            live.tremoloModGain.gain.setTargetAtTime(0, now, 0.015);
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
        const distortionShaper = audioContext.createWaveShaper();
        distortionShaper.oversample = '2x';
        const distortionWet = audioContext.createGain();
        const distortionDry = audioContext.createGain();

        inputNode.connect(distIn);
        distIn.connect(distortionDry);
        distortionDry.connect(distOut);

        distIn.connect(distortionShaper);
        distortionShaper.connect(distortionWet);
        distortionWet.connect(distOut);

        // 2. Echo stage (Roblox DryLevel + Feedback + WetLevel)
        const echoIn = audioContext.createGain();
        const echoOut = audioContext.createGain();
        const echoDry = audioContext.createGain();
        const echoDelay = audioContext.createDelay(5.5);
        const echoFeedback = audioContext.createGain();
        const echoWet = audioContext.createGain();

        distOut.connect(echoIn);
        echoIn.connect(echoDry);
        echoDry.connect(echoOut);

        echoIn.connect(echoDelay);
        echoDelay.connect(echoFeedback);
        echoFeedback.connect(echoDelay);
        echoDelay.connect(echoWet);
        echoWet.connect(echoOut);

        // 3. Flange stage (Roblox Depth, Mix, Rate)
        const flangeIn = audioContext.createGain();
        const flangeOut = audioContext.createGain();
        const flangeBaseDelay = audioContext.createDelay(0.1);
        flangeBaseDelay.delayTime.value = 0.002;
        const flangeLfo = audioContext.createOscillator();
        flangeLfo.type = 'sine';
        const flangeDepthGain = audioContext.createGain();
        const flangeWet = audioContext.createGain();
        const flangeDry = audioContext.createGain();

        echoOut.connect(flangeIn);
        flangeIn.connect(flangeDry);
        flangeDry.connect(flangeOut);

        flangeLfo.connect(flangeDepthGain);
        flangeDepthGain.connect(flangeBaseDelay.delayTime);
        flangeIn.connect(flangeBaseDelay);
        flangeBaseDelay.connect(flangeWet);
        flangeWet.connect(flangeOut);

        // 4. Pitch Shift stage (dual-grain modulated delay lines)
        const pitchIn = audioContext.createGain();
        const pitchOut = audioContext.createGain();
        const pitchDry = audioContext.createGain();
        const pitchWet = audioContext.createGain();

        const pitchPhasor = audioContext.createOscillator();
        pitchPhasor.type = 'sine';
        const pitchSawShaper = audioContext.createWaveShaper();
        pitchSawShaper.curve = this._makeSawtoothCurve(2048);
        const pitchSawGain = audioContext.createGain();

        const pitchDelayA = audioContext.createDelay(0.2);
        const pitchWinA = audioContext.createWaveShaper();
        pitchWinA.curve = this._makePitchShiftWindowCurve(2048, 0);
        const pitchGainA = audioContext.createGain();
        pitchGainA.gain.value = 0;

        const pitchDelayB = audioContext.createDelay(0.2);
        const pitchWinB = audioContext.createWaveShaper();
        pitchWinB.curve = this._makePitchShiftWindowCurve(2048, 0.5);
        const pitchGainB = audioContext.createGain();
        pitchGainB.gain.value = 0;

        flangeOut.connect(pitchIn);
        pitchIn.connect(pitchDry);
        pitchDry.connect(pitchOut);

        pitchPhasor.connect(pitchSawShaper);
        pitchSawShaper.connect(pitchSawGain);
        pitchSawGain.connect(pitchDelayA.delayTime);
        pitchSawGain.connect(pitchDelayB.delayTime);

        pitchPhasor.connect(pitchWinA);
        pitchWinA.connect(pitchGainA.gain);
        pitchPhasor.connect(pitchWinB);
        pitchWinB.connect(pitchGainB.gain);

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
        pitchPhasor.start(0);
        tremoloLfo.start(0);

        const bundle = {
            audioContext,
            inputNode,
            outputNode,
            distortionShaper,
            distortionWet,
            distortionDry,
            echoDelay,
            echoFeedback,
            echoWet,
            echoDry,
            flangeLfo,
            flangeDepthGain,
            flangeWet,
            flangeDry,
            pitchPhasor,
            pitchSawShaper,
            pitchSawGain,
            pitchDelayA,
            pitchWinA,
            pitchGainA,
            pitchDelayB,
            pitchWinB,
            pitchGainB,
            pitchWet,
            pitchDry,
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
        this._syncLiveFx(fxKey);
        return bundle;
    }

    _teardownScopeFx(fxKey) {
        const bundle = this.liveFxNodes.get(fxKey);
        if (!bundle) return;
        try { bundle.flangeLfo.stop(); } catch (e) { /* already stopped */ }
        try { bundle.pitchPhasor.stop(); } catch (e) { /* already stopped */ }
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

    _setEffectProp(effectName, propName, value, soundArg, scopeArg, util) {
        if (!util || !util.target) return;
        const fxKey = this._getFxKey(util.target, scopeArg, soundArg);
        const state = this._getEffectState(fxKey);
        const num = Number(value);
        if (Number.isNaN(num)) return;
        state[effectName][propName] = num;
        this._syncLiveFx(fxKey);
    }

    _hasAnyEnabledFx(fxKey) {
        const state = this._getEffectState(fxKey);
        return Boolean(
            state.distortion.enabled ||
            state.echo.enabled ||
            state.flange.enabled ||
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
        const set = this.activeSounds.get(cloneId);
        if (!set) return;

        const targetSoundName = String(args.SOUND);
        const property = String(args.PROPERTY);
        const rawValue = Number(args.VALUE);

        Array.from(set).forEach((entry) => {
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

    setEffectEnabled(args, util) {
        if (!util || !util.target) return;
        const effectName = String(args.EFFECT);
        const isEnabled = String(args.STATE) === 'on';
        const fxKey = this._getFxKey(util.target, args.SCOPE, args.TARGET_SOUND);
        const state = this._getEffectState(fxKey);

        if (effectName === 'all') {
            Object.keys(state).forEach((k) => {
                if (state[k] && typeof state[k].enabled === 'boolean') {
                    state[k].enabled = isEnabled;
                }
            });
            this._syncLiveFx(fxKey);
            return;
        }

        if (!state[effectName]) return;
        state[effectName].enabled = isEnabled;
        this._syncLiveFx(fxKey);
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
        } else if (defaults[targetEffect]) {
            state[targetEffect] = { ...defaults[targetEffect] };
        }
        this._syncLiveFx(fxKey);
    }

    setDistortionProperty(args, util) {
        this._setEffectProp('distortion', String(args.DIST_PROP), args.VALUE, args.TARGET_SOUND, args.SCOPE, util);
    }

    setEchoProperty(args, util) {
        this._setEffectProp('echo', String(args.ECHO_PROP), args.VALUE, args.TARGET_SOUND, args.SCOPE, util);
    }

    setFlangeProperty(args, util) {
        this._setEffectProp('flange', String(args.FLANGE_PROP), args.VALUE, args.TARGET_SOUND, args.SCOPE, util);
    }

    setPitchShiftProperty(args, util) {
        this._setEffectProp('pitchShift', String(args.PITCH_PROP), args.VALUE, args.TARGET_SOUND, args.SCOPE, util);
    }

    setEqProperty(args, util) {
        this._setEffectProp('eq', String(args.EQ_PROP), args.VALUE, args.TARGET_SOUND, args.SCOPE, util);
    }

    setReverbProperty(args, util) {
        this._setEffectProp('reverb', String(args.REVERB_PROP), args.VALUE, args.TARGET_SOUND, args.SCOPE, util);
    }

    setTremoloProperty(args, util) {
        this._setEffectProp('tremolo', String(args.TREMOLO_PROP), args.VALUE, args.TARGET_SOUND, args.SCOPE, util);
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

                    source.connect(gain);
                    gain.connect(panner);
                    panner.connect(chainTail);

                    const entry = {
                        source,
                        gain,
                        panner,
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
                        try {
                            source.disconnect();
                            gain.disconnect();
                            panner.disconnect();
                        } catch (e) { /* ignore */ }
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

    _stopTarget(cloneId) {
        const set = this.activeSounds.get(cloneId);
        if (!set) return;
        Array.from(set).forEach(({ source, finish }) => {
            try { source.stop(); } catch (e) { /* already stopped */ }
            finish();
        });
        this.activeSounds.delete(cloneId);
    }

    _stopAll() {
        Array.from(this.activeSounds.keys()).forEach(id => this._stopTarget(id));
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
            'polyphonicSounds.description': 'Play overlapping sounds with volume, Roblox-style speed/octave pitch shift/distortion/echo/flange/EQ/reverb/tremolo, pan, loop controls, per-sound or all-sound SFX chains, and live modifiers.'
        }
    }
};
