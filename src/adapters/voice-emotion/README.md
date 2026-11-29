# On-host acoustic emotion recognition

The bundled English and German classifiers run on mono PCM WAV and use cepstral, pitch, voicing and relative energy features. They derive operational labels from acted emotion classes. Anger maps to upset, fear to stressed, happiness to positive and neutral to calm. Disgust, sadness, boredom, insufficient speech, unsupported languages and ambiguous scores produce unknown. A confident local speech-language estimate selects the classifier. The model uses the case language when that estimate is unavailable or weak.

Guest audio transcription uses local Whisper where configured. The transcript passes through the reservation redactor before cloud perception or conversational processing. The case log associates the acoustic result with its authenticated booking and turn. An acoustic handover requires an emitted stressed or upset label with confidence of at least 0.75 and respects an explicit refusal or request to talk later. A configured local recognizer can fail while the acoustic result still qualifies. A successful transcription with a no-speech result does not record a guest turn.

## Data and evaluation

English weights contain information from CREMA-D by Cao, Cooper, Keutmann, Gur, Nenkova and Verma under the Open Database License 1.0. Individual database contents use Database Contents License 1.0. The scripts pin the source revision and provide the derivation of the source subset and features. Retain the dataset attribution and license notice with distributed weights. [CREMA-D](https://github.com/CheyneyComputerScience/CREMA-D/tree/1658cd342dff90010aa843eaeebd53610a08b1dc), [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/), [DbCL 1.0](https://opendatacommons.org/licenses/dbcl/1-0/).

German weights were trained on Berlin EmoDB 1.3.0 by Felix Burkhardt, Astrid Paeschke, Miriam Kienast, Walter F. Sendlmeier and Benjamin Weiss, released under Creative Commons Attribution 4.0. We derived features, trained a classifier and made independent speaker partitions. Retain this attribution and the source and license links with distributed weights. [Berlin EmoDB 1.3.0](https://zenodo.org/records/7447302), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

The English corpus has 4,352 qualifying recordings from 91 actors across disjoint fit, calibration and held-out groups of 63, 14 and 14 speakers. The German corpus has 535 recordings from 10 actors split into separate groups of six, two and two speakers. The German evaluation uses this project's held-out speakers 13 and 15.

| Held-out metric | English | German |
| --- | ---: | ---: |
| Recordings | 672 | 117 |
| Exact source class accuracy before abstention | 50.3% | 66.7% |
| Unknown output | 586 of 672 | 100 of 117 |
| Handover threshold reached | 54 of 672 | 11 of 117 |
| Handover predictions matching exact source class | 46 of 54 | 10 of 11 |
| Handover threshold reached on a non-distress clip | 5 of 448 (1.1%) | 1 of 77 (1.3%) |
| Anger or fear clips reaching the handover threshold | 49 of 224 | 10 of 40 |
| Upset clips detected at handover threshold | 36 of 112 | 10 of 25 |
| Stressed clips detected at handover threshold | 10 of 112 | 0 of 15 |

German calibration supported upset and calm emission. It abstains when fear or happiness has the strongest score. Both models have limited recall at the handover threshold. The acoustic front end also abstains on clips longer than 9.5 seconds. Longer turns can still use local transcription. The tests use actors reading studio phrases. They leave performance on spontaneous guest speech, mixed speakers and noisy microphone conditions unmeasured.

Applying the German model to the same English holdout reached the handover threshold on 9 of 672 clips, including 2 of 448 non-distress clips. Applying the English model to the same German holdout reached it on 50 of 117 clips, including 25 of 77 non-distress clips (32.5%). The case-language fallback therefore has a substantial false-handover risk when the recorded speech is German and the case is English. These counts measure the acoustic threshold. Authorization, current case ownership and explicit contact intent also affect whether a call transfers.

## Repeat the speech checks

Python with NumPy and SciPy, Node.js 24, the installed project dependencies and FFmpeg are sufficient for the checks. The public reference recordings stay in a scratch directory.

```sh
samples="$(mktemp -d)"
python3 scripts/voice-emotion/fetch-crema.py "$samples" \
  1004_DFA_ANG_XX.wav 1004_DFA_NEU_XX.wav \
  1069_TAI_NEU_XX.wav 1069_DFA_HAP_XX.wav 1069_DFA_FEA_XX.wav
ARBIO_VOICE_EVAL_DIR="$samples" npm test -- src/adapters/voice-emotion \
  src/server/engine/io/voice-emotion.test.ts src/server/voice-handover/flow.test.ts \
  src/server/pilot/realtime-routes.test.ts
```

To include German fixture tests, extract the archive from the pinned Berlin EmoDB release linked above and set `ARBIO_VOICE_EVAL_DE_DIR` to its `emodb/wav` directory. Keep both source datasets outside Git.

Set `LOCAL_WHISPER_MODEL` and, if needed, `LOCAL_WHISPER_BIN` to include the real Whisper regressions in the case adapter, Voice Calls and Pilot. These tests stream the held-out public clips through the configured local executable.

On macOS you can also test a synthesized whispered request through the same Voice Calls route.

```sh
say -v Whisper -r 150 -o "$samples/request.aiff" 'Please let me speak to a real person.'
ffmpeg -i "$samples/request.aiff" -ac 1 -ar 24000 -c:a pcm_s16le "$samples/request.wav"
ARBIO_VOICE_WHISPERED_REQUEST_WAV="$samples/request.wav" \
  npm test -- src/server/voice-handover/flow.test.ts
```

To fit and evaluate the model, fetch the full pinned subset with no filenames and run the extractor followed by training. The source features and all recordings remain in the scratch directory.

```sh
python3 scripts/voice-emotion/fetch-crema.py "$samples"
node --import tsx scripts/voice-emotion/extract.ts "$samples" "$samples/features.json"
python3 scripts/voice-emotion/train.py "$samples/features.json" "$samples/crema-d-acoustic-v1.json"
node --import tsx scripts/voice-emotion/evaluate.ts crema "$samples"
node --import tsx scripts/voice-emotion/extract.ts "$german_wavs" "$samples/emodb-features.json" emodb
python3 scripts/voice-emotion/train.py "$samples/emodb-features.json" "$samples/emodb-acoustic-v1.json"
node --import tsx scripts/voice-emotion/evaluate.ts emodb "$german_wavs"
```

Pass an explicit model language (`en` or `de`) after the WAV directory to repeat the swapped-language comparisons on the same held-out speakers. Add `--held-out-only` if the directory contains only the complete held-out split. The evaluator records the manifest fingerprint and verifies its clip count. The default mode also checks the manifest against the full pinned source corpus.
