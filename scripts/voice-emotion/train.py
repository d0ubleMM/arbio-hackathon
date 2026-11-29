"""Fit and evaluate a six-class acoustic model, with speakers held apart across splits."""
import json
from pathlib import Path
import platform
import sys

import numpy as np
import scipy
from scipy.optimize import minimize, minimize_scalar
from scipy.special import softmax

CREMA = ("ANG", "DIS", "FEA", "HAP", "NEU", "SAD")
EMODB = (*CREMA, "BOR")
USABLE = {"ANG", "FEA", "HAP", "NEU"}
HIDDEN_SIZE = 32
REGULARIZATION = 0.006


def forward(x, w1, b1, w2, b2):
    hidden = np.tanh(x @ w1.T + b1)
    return hidden, hidden @ w2.T + b2


def fit(x, y, labels):
    rng = np.random.default_rng(9147)
    inputs = x.shape[1]
    first = HIDDEN_SIZE * inputs
    second = first + HIDDEN_SIZE
    third = second + len(labels) * HIDDEN_SIZE

    def unpack(vector):
        return (vector[:first].reshape(HIDDEN_SIZE, inputs), vector[first:second],
                vector[second:third].reshape(len(labels), HIDDEN_SIZE), vector[third:])

    def score(vector):
        w1, b1, w2, b2 = unpack(vector)
        hidden, logits = forward(x, w1, b1, w2, b2)
        p = softmax(logits, axis=1)
        loss = -np.log(np.maximum(1e-12, p[np.arange(len(y)), y])).mean()
        loss += 0.5 * REGULARIZATION * (np.square(w1).sum() + np.square(w2).sum())
        p[np.arange(len(y)), y] -= 1
        p /= len(y)
        h = (p @ w2) * (1 - hidden ** 2)
        grad = np.concatenate(((h.T @ x + REGULARIZATION * w1).ravel(), h.sum(axis=0),
                               (p.T @ hidden + REGULARIZATION * w2).ravel(), p.sum(axis=0)))
        return loss, grad

    initial = rng.normal(0, 0.06, third + len(labels))
    result = minimize(score, initial, jac=True, method="L-BFGS-B", options={"maxiter": 300})
    if not np.all(np.isfinite(result.x)):
        raise ValueError("Training did not return finite coefficients")
    return unpack(result.x)


def acceptance(p, y, thresholds, labels):
    prediction = p.argmax(axis=1)
    scores = p.max(axis=1)
    accepted = np.array([score >= thresholds[label] and labels[label] in USABLE
                         for label, score in zip(prediction, scores)])
    return {
        "recordings": len(y),
        "sourceClassAccuracy": round(float(np.mean(prediction == y)), 4),
        "labels": {
            label: {
                "accepted": int(np.count_nonzero(accepted & (prediction == i))),
                "correct": int(np.count_nonzero(accepted & (prediction == i) & (y == i))),
                "ofClass": int(np.count_nonzero(y == i)),
            }
            for i, label in enumerate(labels) if label in USABLE
        },
    }


def main():
    feature_set = json.loads(Path(sys.argv[1]).read_text())
    is_german = feature_set["dataset"] == "emodb"
    labels = EMODB if is_german else CREMA
    rows = feature_set["rows"]
    all_x = np.array([row["features"] for row in rows])
    all_y = np.array([labels.index(row["emotion"]) for row in rows])
    all_speakers = np.array([row["speaker"] for row in rows])
    speakers = np.unique(all_speakers)
    expected = (10, 535) if is_german else (91, 4354)
    if (len(speakers), feature_set["sourceFiles"]) != expected or len(rows) < expected[1] - 6:
        raise ValueError("The full training subset is required")
    np.random.default_rng(77221).shuffle(speakers)
    fit_end, validation_end = (6, 8) if is_german else (63, 77)
    train, validation, test = [np.isin(all_speakers, part) for part in np.split(speakers, [fit_end, validation_end])]
    center = all_x[train].mean(axis=0)
    scale = np.maximum(1e-6, all_x[train].std(axis=0))
    x = np.clip((all_x - center) / scale, -7, 7)
    model = fit(x[train], all_y[train], labels)
    logits = forward(x, *model)[1]

    def calibration_loss(temperature):
        p = softmax(logits[validation] / temperature, axis=1)
        return -np.log(np.maximum(1e-12, p[np.arange(len(p)), all_y[validation]])).mean()

    temperature = minimize_scalar(calibration_loss, bounds=(0.5, 5.0), method="bounded").x
    probabilities = softmax(logits / temperature, axis=1)
    # Conservative emission thresholds selected on the validation speakers.
    thresholds = [0.65, 1.0, 0.70, 0.75, 0.65, 1.0]
    if is_german:
        thresholds = [1.0] * len(labels)
        predictions = probabilities.argmax(axis=1)
        scores = probabilities.max(axis=1)
        for i, label in enumerate(labels):
            if label not in USABLE:
                continue
            for threshold in (0.65, 0.70, 0.75, 0.80, 0.85, 0.90, 0.95):
                mask = validation & (predictions == i) & (scores >= threshold)
                if np.count_nonzero(mask) >= 3 and np.mean(all_y[mask] == i) >= 0.80:
                    thresholds[i] = threshold
                    break

    w1, b1, w2, b2 = model
    metrics = {
        "trainingRecordings": int(np.count_nonzero(train)),
        "validation": acceptance(probabilities[validation], all_y[validation], thresholds, labels),
        "heldOut": acceptance(probabilities[test], all_y[test], thresholds, labels),
        "heldOutSpeakers": sorted(int(x) for x in speakers[validation_end:]),
    }
    artifact = {
        "training": {
            "source": "Berlin EmoDB / Zenodo 7447302" if is_german else "CREMA-D / 1658cd342dff90010aa843eaeebd53610a08b1dc",
            "sourceFiles": feature_set["sourceFiles"], "sourceManifestSha256": feature_set["sourceManifestSha256"],
            "python": platform.python_version(), "numpy": np.__version__, "scipy": scipy.__version__,
        },
        "classes": list(labels), "temperature": round(float(temperature), 7), "thresholds": thresholds,
        "mean": center.round(7).tolist(), "scale": scale.round(7).tolist(),
        "inputWeights": w1.round(7).tolist(), "hiddenBias": b1.round(7).tolist(),
        "outputWeights": w2.round(7).tolist(), "outputBias": b2.round(7).tolist(),
        "evaluation": metrics,
    }
    # Preserve one row per unit so the numerical artifact stays diffable.
    fields = []
    for name, value in artifact.items():
        if name.endswith("Weights"):
            content = "[\n    " + ",\n    ".join(json.dumps(row) for row in value) + "\n  ]"
        else:
            content = json.dumps(value)
        fields.append(f'  "{name}": {content}')
    Path(sys.argv[2]).write_text("{\n" + ",\n".join(fields) + "\n}\n")
    print(json.dumps({"thresholds": thresholds, **metrics}, indent=2))


if __name__ == "__main__":
    main()
