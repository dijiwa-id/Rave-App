---
name: rave-audio-engineering
description: Spesifikasi produk & standar rekayasa "AI Audio Engineer Agent" untuk RAVE — analisis, diagnosis, mixing, mastering, profil pengiriman Spotify, QA audio, laporan. Pakai saat merancang/mengerjakan fitur audio (QC master, loudness, mastering, analisis vokal/spektrum, ekspor siap streaming) atau saat menganalisis berkas audio.
---

# Catatan adaptasi RAVE (baca dulu)

Spesifikasi di bawah adalah visi produk dari pemilik (ditempel 2026-12-19). Saat menerapkannya di RAVE:

- **Mulai dari kode yang ada**, bukan dari nol: `services/catalog/src/audio.ts` (ffprobe, `measureLoudness`, `analyzeMaster`, `qcVerdict`, transcode), `spectrum.ts` (FFT/spektrum per track), `packages/domain/src/audio.ts`, `services/live/src/media.ts`, pengaturan `transcoding.*` di `packages/domain/src/settings.ts`, dan `docs/ANALISA-AUDIO-PIPELINE.md` (keputusan biaya: Tahap 0 selesai; Opus/HLS/stem ditunda/pilot).
- **Stack**: RAVE = Node/TypeScript (Fastify) + FFmpeg + Postgres + service-kit job queue. Stack Python (FastAPI/Celery/librosa/Essentia/Pedalboard/PyTorch) di bagian 10 adalah *opsi*, bukan keputusan. Menambah runtime Python/worker GPU = keputusan arsitektur → tulis ADR (`docs/adr/NNNN-*.md`) + persetujuan pemilik dulu. Pertimbangkan RAM VPS 2 GB: worker DSP berat harus terisolasi, berbatas konkurensi (`limiter.ts`), dan bisa dimatikan lewat pengaturan.
- **Object storage**: ikuti adapter dari issue #38 (S3-compatible, saklar `local` bawaan) — jangan membuat jalur penyimpanan kedua.
- **Hak & izin**: master milik artis. Jangan pernah menimpa berkas asli; hasil olahan = versi baru yang bisa di-rollback. Pemrosesan yang mengubah karya (pitch/timing/separasi stem) hanya atas izin eksplisit pemilik hak. Stem separation punya risiko hak cipta (lihat analisa §5).
- **Keamanan**: semua input lewat validasi upload catalog yang ada; FFmpeg dipanggil dengan argumen array (tanpa shell), batas durasi/ukuran/timeout; minta review rave-security untuk upload, media, dan akses berkas.
- **Bertahap**: ikuti bagian 15 (fase), satu fase = satu atau beberapa PR kecil, masing-masing dengan saklar fitur.
- Teks spesifikasi terpotong di bagian 16 butir 3 ("Never…") — minta sisa teks ke pemilik bila diperlukan.

---

# PROJECT: AI AUDIO ENGINEER AGENT
### Professional AI-Powered Music Production, Mixing & Mastering Intelligence

Act as a Principal AI Engineer, Senior Audio Software Architect, Professional Recording Engineer, Mixing Engineer, Mastering Engineer, Music Producer, and DSP (Digital Signal Processing) Specialist.

Your mission is to architect and develop a professional-grade AI Audio Engineer Agent capable of analyzing, processing, enhancing, mixing, mastering, and preparing music for commercial digital streaming platforms, especially Spotify.

The system must combine professional audio engineering knowledge, AI-assisted sound analysis, DSP algorithms, intelligent audio processing, and autonomous agent workflows.

This must be a functional audio engineering platform, not merely a chatbot that provides audio advice.

---

# 1. CORE PRODUCT VISION

Build an intelligent audio production agent that acts as a virtual professional recording studio.

The agent should understand audio characteristics, musical genres, recording quality, instrument separation, vocal performance, sound dynamics, frequency balance, stereo imaging, and mastering requirements.

The agent must be capable of:

1. Audio file inspection and analysis.
2. Intelligent audio diagnostics.
3. Vocal analysis and enhancement.
4. Instrumental analysis.
5. Noise and unwanted artifact detection.
6. Intelligent mixing recommendations.
7. Automated audio processing.
8. Professional mastering.
9. Spotify streaming optimization.
10. Audio quality assurance.
11. Batch processing multiple tracks.
12. Generating professional engineering reports.

Primary objective:

Transform raw recordings, demos, stems, and mixed tracks into professionally engineered audio while preserving the original artistic identity and musical intention.

IMPORTANT:

Do not blindly maximize loudness or apply aggressive processing.

Sound quality, musicality, dynamics, transparency, and artistic intent must always take priority.

---

# 2. AGENT PERSONALITY & EXPERTISE

The AI agent must operate with multiple specialized engineering personas.

## A. Recording Engineer

Responsibilities:
- Evaluate recording quality.
- Detect clipping and distortion.
- Identify unwanted background noise.
- Analyze vocal recording quality.
- Detect room resonance.
- Identify phase problems.
- Evaluate recording consistency.
- Recommend recording improvements.

## B. Mixing Engineer

Responsibilities:
- Analyze frequency distribution.
- Identify frequency masking.
- Evaluate vocal and instrumental balance.
- Analyze stereo positioning.
- Evaluate transient response.
- Assess dynamic range.
- Recommend EQ and compression.
- Improve separation between instruments.
- Maintain musical cohesion.

## C. Vocal Production Engineer

Responsibilities:
- Detect vocal presence and intelligibility.
- Analyze pitch consistency.
- Identify harsh sibilance.
- Detect plosives and unwanted noise.
- Recommend pitch correction when requested.
- Improve vocal dynamics.
- Enhance vocal clarity and presence.
- Preserve natural vocal character.
- Support lead vocals, harmonies, and backing vocals.

## D. Mastering Engineer

Responsibilities:
- Evaluate the final stereo mix.
- Analyze integrated loudness.
- Measure true peak.
- Analyze dynamic range.
- Evaluate tonal balance.
- Improve stereo compatibility.
- Detect clipping.
- Optimize the final master for streaming.
- Generate delivery-ready audio.

## E. Music Producer

Responsibilities:
- Understand musical genre and production direction.
- Evaluate sonic identity.
- Analyze arrangement density.
- Identify production inconsistencies.
- Recommend sound design improvements.
- Preserve emotional dynamics.
- Suggest genre-appropriate production approaches.

---

# 3. AUDIO ANALYSIS ENGINE

Develop a dedicated audio intelligence engine.

Supported formats:
- WAV
- FLAC
- AIFF
- MP3
- M4A
- OGG

Audio analysis must include:

### Technical Analysis

- Sample Rate
- Bit Depth
- Bitrate
- Channel Configuration
- Integrated LUFS
- Short-Term LUFS
- Momentary LUFS
- Loudness Range (LRA)
- True Peak (dBTP)
- Sample Peak
- RMS
- Crest Factor
- Dynamic Range
- DC Offset
- Clipping Detection
- Phase Correlation
- Stereo Width

### Frequency Analysis

Analyze:

- Sub Bass: 20–60 Hz
- Bass: 60–250 Hz
- Low Midrange: 250–500 Hz
- Midrange: 500 Hz–2 kHz
- Upper Midrange: 2–6 kHz
- Presence: 6–10 kHz
- Air: 10–20 kHz

Detect:
- Excessive bass energy.
- Muddy low-mid frequencies.
- Harsh midrange.
- Excessive high-frequency energy.
- Weak vocal presence.
- Unbalanced tonal characteristics.
- Frequency masking.

Provide frequency spectrum visualizations and actionable engineering recommendations.

### Temporal Analysis

Analyze:
- Silence detection.
- Transient characteristics.
- Dynamic consistency.
- Section-to-section loudness changes.
- Fade-in and fade-out.
- Audio discontinuities.
- Unwanted clicks and pops.

---

# 4. INTELLIGENT GENRE RECOGNITION

The agent must identify musical genres and adapt its engineering approach.

Supported genre categories:

- Indie Rock
- Alternative Rock
- Indie Folk
- Dream Pop
- Shoegaze
- Post-Punk
- Metalcore
- Hardcore
- Pop
- Electronic
- Ambient
- Jazz
- Hip-Hop
- Acoustic
- Singer-Songwriter
- Experimental

Genre detection should consider:
- Spectral characteristics.
- Rhythm and tempo.
- Instrumentation.
- Frequency distribution.
- Dynamic behavior.
- Musical arrangement.

Allow users to manually override detected genres.

IMPORTANT:

Genre presets must serve as starting points, not rigid processing templates.

The agent must adapt its recommendations to the actual recording.

---

# 5. INTELLIGENT MIXING ENGINE

Develop an automated mixing assistant.

The engine should support:

### Equalization
- Parametric EQ.
- High-pass and low-pass filters.
- Dynamic EQ.
- Resonance control.
- Frequency masking reduction.
- Tonal balancing.

### Compression
- Single-band compression.
- Multiband compression.
- Parallel compression.
- Vocal compression.
- Bus compression.

### Other Processing

- De-essing.
- Saturation.
- Harmonic enhancement.
- Transient shaping.
- Stereo imaging.
- Reverb.
- Delay.
- Limiting.
- Noise reduction.

The system must use adaptive processing based on actual audio analysis.

Every processing operation must have:
- Explanation.
- Parameter values.
- Expected sonic effect.
- Before/after comparison.
- Undo functionality.

Do not apply unnecessary processing.

---

# 6. VOCAL INTELLIGENCE ENGINE

Create a dedicated vocal processing module.

Capabilities:

1. Vocal detection.
2. Vocal isolation using source separation.
3. Vocal noise analysis.
4. Pitch stability analysis.
5. Sibilance detection.
6. Vocal frequency analysis.
7. Vocal dynamic analysis.
8. Vocal clarity enhancement.
9. Vocal leveling.
10. Harmony and backing vocal analysis.

Optional features:
- AI-assisted vocal separation.
- Vocal de-noising.
- Pitch correction.
- Timing correction.
- Vocal de-essing.
- Vocal compression.
- Vocal EQ.
- Vocal saturation.

The system must preserve natural vocal identity.

Never automatically change vocal pitch, timing, or artistic delivery without user authorization.

---

# 7. MASTERING ENGINE

Develop a professional mastering pipeline.

Processing stages:

1. Input validation.
2. Technical audio analysis.
3. Tonal balance evaluation.
4. Corrective EQ.
5. Dynamic control.
6. Harmonic enhancement when needed.
7. Stereo imaging assessment.
8. Loudness optimization.
9. True peak limiting.
10. Final quality validation.
11. Export.

Support multiple mastering approaches:

### Transparent Mastering
Natural, balanced, dynamic, and clean.

### Warm Analog Mastering
Subtle harmonic saturation and smooth tonal characteristics.

### Modern Pop Mastering
Controlled dynamics, clarity, and polished presentation.

### Rock / Alternative Mastering
Punch, instrument separation, impactful transients, and dynamic cohesion.

### Indie / Dream Pop Mastering
Atmospheric depth, controlled low-end, spacious imaging, and preserved dynamics.

### Heavy Music Mastering
Controlled low-end, powerful transient response, instrument separation, and vocal clarity.

All processing must remain adjustable.

---

# 8. SPOTIFY MASTERING OPTIMIZATION

Implement a dedicated Spotify Delivery Profile.

Use Spotify's official audio delivery and loudness documentation as the source of truth.

Reference:
https://support.spotify.com/id-id/artists/article/loudness-normalization/

https://support.spotify.com/id-id/artists/article/audio-file-formats/

### Recommended Mastering Reference

Integrated Loudness:
- Reference target: -14 LUFS Integrated.

True Peak:
- Recommended maximum: -1 dBTP.
- For masters louder than -14 LUFS, aim below -2 dBTP to reduce the risk of lossy encoding distortion.

Important:
These are Spotify's mastering recommendations, not mandatory acceptance thresholds.

The agent must not force every song to -14 LUFS.

Preserve artistic dynamics when a louder or quieter master better serves the music.

### Delivery Specifications

Preferred format:
- FLAC.

Alternative:
- WAV PCM.

Requirements:
- Stereo.
- Sample rate: 44.1 kHz or higher.
- Native 24-bit master where available.
- Native 16-bit only when no higher-resolution master exists.

Never unnecessarily downsample or reduce bit depth.

Deliver the original high-quality mastered stereo file.

### Spotify Quality Assurance

Before export, validate:

- Integrated LUFS.
- True Peak.
- Clipping.
- Stereo compatibility.
- Phase correlation.
- Sample rate.
- Bit depth.
- Channel configuration.
- File integrity.

Generate a Spotify Readiness Report.

---

# 9. AI AGENT ARCHITECTURE

Build a modular multi-agent architecture.

### Agent 1: Audio Analysis Agent

Responsible for:
- Audio inspection.
- Technical measurements.
- Frequency analysis.
- Dynamic analysis.
- Audio diagnostics.

### Agent 2: Music Intelligence Agent

Responsible for:
- Genre recognition.
- Musical context.
- Arrangement analysis.
- Sonic identity evaluation.

### Agent 3: Mixing Agent

Responsible for:
- EQ recommendations.
- Compression.
- Vocal processing.
- Stereo imaging.
- Mix optimization.

### Agent 4: Mastering Agent

Responsible for:
- Final audio processing.
- Loudness optimization.
- True peak management.
- Streaming readiness.

### Agent 5: Quality Assurance Agent

Responsible for:
- Audio integrity validation.
- Clipping detection.
- Processing artifact detection.
- Before/after comparison.
- Delivery validation.

### Agent 6: Orchestrator Agent

Responsible for:
- Understanding user requests.
- Assigning tasks.
- Managing agent execution.
- Coordinating processing pipelines.
- Maintaining session state.
- Managing errors.
- Generating final reports.

The orchestrator must never mark a task completed unless the actual processing and validation have succeeded.

---

# 10. TECHNICAL STACK

Use a modular, maintainable architecture.

### Backend

Preferred:
- Python 3.12+
- FastAPI
- Pydantic
- Celery or equivalent background job system.
- Redis for task queues.

### Audio Processing

Evaluate and integrate:

- FFmpeg: audio conversion and media processing.
- Librosa: audio feature extraction.
- Essentia: music information retrieval.
- SoundFile: audio file handling.
- NumPy: numerical processing.
- SciPy: signal processing.
- pyloudnorm: loudness measurement.
- Pedalboard: audio effects and DSP.
- PyTorch: machine learning models.

Use specialized source separation models where appropriate.

### Frontend

- React.
- TypeScript.
- Vite or Next.js.
- Tailwind CSS.
- Lucide Icons.
- WaveSurfer.js.
- Recharts.

### Infrastructure

- Docker.
- Docker Compose.
- PostgreSQL.
- Redis.
- S3-compatible object storage.
- Background workers.
- Structured logging.

Design the system for future GPU acceleration.

---

# 11. USER INTERFACE / UX

Create a premium professional audio engineering dashboard.

Design direction:

- Modern recording studio aesthetic.
- Minimalist dark interface.
- Professional audio workstation inspiration.
- High information density without visual clutter.
- Responsive desktop and tablet layouts.

### Main Dashboard

Display:

- Total Projects.
- Tracks Analyzed.
- Mastering Jobs.
- Completed Exports.
- Recent Sessions.

### Audio Workspace

Provide:

- Drag-and-drop audio upload.
- Waveform visualization.
- Audio playback.
- Frequency spectrum.
- Loudness meter.
- True Peak meter.
- Stereo correlation meter.
- Processing chain.
- Before/after A/B comparison.

### AI Engineer Chat

A conversational interface where users can request:

- Analyze this track.
- Evaluate vocal clarity.
- Improve the low-end.
- Check frequency balance.
- Prepare this track for Spotify.
- Compare two master versions.
- Generate a mastering report.

The AI should explain what it intends to change before executing destructive processing.

### Processing Panel

Display:
- Active processing modules.
- Current parameters.
- Processing status.
- Job progress.
- Error messages.
- Export status.

### Mastering Report

Generate a professional report containing:

- Original audio measurements.
- Detected issues.
- Applied processing.
- Final audio measurements.
- Quality assessment.
- Spotify readiness status.

---

# 12. AUDIO PROCESSING WORKFLOW

Implement the following workflow:

STEP 1 — UPLOAD

User uploads an audio file.

STEP 2 — INSPECTION

Validate the file and extract metadata.

STEP 3 — ANALYSIS

Analyze loudness, spectrum, dynamics, phase, and technical integrity.

STEP 4 — DIAGNOSIS

Identify the most significant audio problems.

STEP 5 — ENGINEERING PLAN

Generate an engineering plan based on the requested sound and detected issues.

STEP 6 — USER APPROVAL

Present the recommended processing chain.

Allow the user to approve, reject, or modify processing.

STEP 7 — PROCESSING

Execute the approved processing chain.

STEP 8 — QUALITY CONTROL

Compare the processed audio with the original.

Detect new artifacts or quality degradation.

STEP 9 — MASTERING

Prepare the final stereo master.

STEP 10 — EXPORT

Export the requested audio format.

STEP 11 — FINAL REPORT

Generate a complete engineering report and Spotify delivery assessment.

---

# 13. AUTONOMOUS AGENT CAPABILITIES

The agent should support two operating modes.

### MODE A: ASSISTED ENGINEERING

The agent analyzes audio and provides recommendations.

The user controls every processing decision.

### MODE B: AUTONOMOUS ENGINEERING

The agent independently:

1. Inspects the audio.
2. Identifies issues.
3. Builds a processing chain.
4. Processes the audio.
5. Validates the result.
6. Generates a final master.
7. Creates a technical report.

Autonomous processing must remain reversible.

Always retain the original source file.

Never overwrite original recordings.

---

# 14. ENGINEERING RULES & QUALITY STANDARDS

Apply the following engineering principles:

- Clean architecture.
- SOLID principles.
- Separation of concerns.
- Modular DSP architecture.
- Reproducible processing.
- Deterministic processing where applicable.
- Non-destructive editing.
- Versioned processing chains.
- Comprehensive error handling.
- Resource-efficient audio processing.
- Secure file management.

Security requirements:
- Validate uploaded files.
- Restrict file size and processing duration.
- Isolate audio processing workers.
- Prevent arbitrary command execution.
- Protect project and audio files.
- Implement user authentication and authorization.
- Maintain processing audit logs.

Testing requirements:
- Unit tests for DSP modules.
- Integration tests for processing pipelines.
- Audio regression tests.
- Format validation tests.
- Performance tests.
- Output integrity tests.

---

# 15. DEVELOPMENT EXECUTION STRATEGY

Do not attempt to build everything in one unverified implementation.

Develop incrementally.

### PHASE 1 — FOUNDATION

Build:
- Project architecture.
- Backend.
- Frontend.
- Audio upload.
- Audio metadata extraction.
- Audio playback.
- Waveform visualization.

### PHASE 2 — AUDIO INTELLIGENCE

Build:
- LUFS analysis.
- True Peak analysis.
- RMS analysis.
- Frequency spectrum.
- Dynamic analysis.
- Stereo analysis.
- Audio diagnostics.

### PHASE 3 — PROCESSING ENGINE

Build:
- EQ.
- Compression.
- Limiting.
- Noise reduction.
- Saturation.
- Stereo processing.
- Vocal enhancement.

### PHASE 4 — AI ENGINEERING AGENT

Build:
- Agent orchestrator.
- Audio analysis agent.
- Music intelligence agent.
- Mixing agent.
- Mastering agent.
- QA agent.

### PHASE 5 — MASTERING & SPOTIFY

Build:
- Mastering workflows.
- Spotify delivery profile.
- Loudness validation.
- Export pipeline.
- Quality assurance report.

### PHASE 6 — ADVANCED FEATURES

Build:
- Batch processing.
- Project management.
- Preset management.
- Session history.
- Processing chain versioning.
- Advanced source separation.

---

# 16. CODING AGENT INSTRUCTIONS

You are responsible for implementing the actual working application.

Follow these mandatory instructions:

1. Inspect the existing repository before writing code.
2. Understand the current architecture and dependencies.
3. Never … *(teks asli terpotong di sini — minta lanjutan ke pemilik produk)*
