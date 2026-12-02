"""One §4.5 component; never checks out or commits a subject."""

import argparse
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile


FIRST = "95a915d83063c0c30a6deba77e6437f6da0f4155"
FIRST_TREE = "23941b0e36387799a2bcefa84c7c9e60004ce4a7"
PATCH_SHA = "82edb4665e3430e2322b62d5171d144a496fa725177a643680c81f21030d258b"
HERE = "tools/refactor/ship-admission-eligibility"
PKG = "packages/opencode-directorate"
SHIP = f"{PKG}/src/workflow/ship"
OPERATIONS = ("queue", "sealedFor")
NEGATIVE = "Ship admission FIFO and sealed kickoff scope mismatch discriminators"
FULL_COUNT = 10_000
SEED = "0x67de521b"
MUTATIONS = dict(zip(OPERATIONS, ("fifo", "scope"), strict=True))
FRAGMENT_PATHS = [
    f"{SHIP}/machine/{name}.ts"
    for name in ("assessing", "job-routing", "machine", "recovery-routing", "route")
] + [f"{PKG}/test/ship-live-routing.test.ts"]
CHANGED = {
    "machine/assessing.ts": (
        "ddb21c54c389bd3ed152c744aa1248f8903d5afa", "6fb94d3fbc327bfc65902b0a34f3188feb784f42"
    ),
    "machine/job-routing.ts": (
        "01fa625ce3783dabe7899c5e362e32c5a1139c2e", "4df1a2e4303470b14a3113eab83714290ec9807c"
    ),
    "machine/machine.ts": (
        "f00b9036bbc310c09218eefb78a42806940b6085", "fb4f6e8187a75b85a3b504896016fded137fe162"
    ),
    "machine/route.ts": (
        "89241ea59b3325bc02c15c56e16fc306d639f4f4", "d68c7999fa3fa5adef9b21667848a0ab3fa727c6"
    ),
}
CALLS = {
    f"{SHIP}/machine/machine.ts": r"\b(?:queue|admitJob)\b|^\s+(?:COMMAND|DELETED|ENQUEUED|IDLE|MOVED|SEALED|SETTLED|TERMINAL):",
    f"{SHIP}/machine/job-routing.ts": r"export const queue|accepted: requestId|JobSchema.make|inbox: \[...context.inbox",
    f"{SHIP}/machine/route.ts": r"const sealedFor|parseRequest\(|requestedScope|scopeMismatch|recheckOf !== tip|Sealed: .*sealedFor|appendSealToChain\(state",
    f"{SHIP}/machine/assessing.ts": r"export const loadingState|const reading = route\(",
    f"{SHIP}/machine/progress.ts": r"answering:|committing:|actions\.(done|supersede)",
    f"{SHIP}/machine/reconciling.ts": r"export const attachingState|intent: \"LinkSeal\"",
    f"{SHIP}/desk.ts": r"const finishWith|const finish = finishWith|replies\.(commands|hooks|events)|supersede:",
    f"{SHIP}/effect/committed.ts": r"export const committed|writer.commit|input.answer",
    f"{SHIP}/effect/linked.ts": r"export const linked|writer.link|\.finish\(",
    f"{PKG}/src/workflow/review/request.ts": r"const SCOPE_FLAG|const parseRequest|isReviewScope\(scope\)",
}


def need(condition, message):
    if not condition:
        raise ValueError(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def fullhex(text, size=40):
    return isinstance(text, str) and bool(re.fullmatch(rf"[0-9a-f]{{{size}}}", text))


def scope_artifact(artifact, count, native_exit):
    keys = {"entered", "distinct", "seed", "native_exit", "coverage", "outcome",
            "input_sha256", "output_sha256", "schedule_sha256", "tape_sha256"}
    need(isinstance(artifact, dict) and set(artifact) == keys, "invalid executed stream record")
    need((artifact["entered"], artifact["distinct"], artifact["seed"], artifact["native_exit"])
         == (count, count, SEED, native_exit), "wrong executed stream count/seed/status")
    for key in ("coverage", "outcome"):
        groups = artifact[key]
        need(isinstance(groups, dict) and all(type(n) is int and n > 0 for n in groups.values())
             and sum(groups.values()) == count, f"wrong executed stream {key}")
    for key in ("input_sha256", "output_sha256", "schedule_sha256", "tape_sha256"):
        need(fullhex(artifact[key], 64), f"invalid executed stream {key}")


def check_streams(streams, contrasts):
    need(isinstance(streams, dict) and isinstance(contrasts, dict)
         and set(streams) == set(contrasts) == set(OPERATIONS), "missing executed operation records")
    for op in OPERATIONS:
        positive = streams[op]
        contrast = contrasts[op]
        need(isinstance(positive, dict) and set(positive) == {"prior", "candidate"}
             and isinstance(contrast, dict) and set(contrast) == {"prior", "candidate", "mutated"},
             f"{op}: missing executed sides")
        for side in ("prior", "candidate"):
            scope_artifact(positive[side], FULL_COUNT, 0)
            scope_artifact(contrast[side], 1, 0)
        scope_artifact(contrast["mutated"], 1, 1)
        need(positive["prior"] == positive["candidate"] and contrast["prior"] == contrast["candidate"],
             f"{op}: pre-switch clean execution streams differ")
        need(contrast["mutated"]["input_sha256"] == contrast["candidate"]["input_sha256"]
             and contrast["mutated"]["output_sha256"] != contrast["candidate"]["output_sha256"],
             f"{op}: pre-switch contrast lacks same-input output divergence")


def verify_replay(executed, recorded, label):
    need(executed.keys() == recorded.keys(), f"{label}: replay operation inventory differs")
    for op in OPERATIONS:
        need(executed[op].keys() == recorded[op].keys(), f"{label}: {op} replay side inventory differs")
        for side, stream in executed[op].items():
            expected = recorded[op][side]
            differences = sorted(key for key in stream.keys() | expected.keys()
                                 if stream.get(key) != expected.get(key))
            need(not differences, f"signed product {label} differ from executed pre-switch "
                 f"{label}: {op}/{side}: {', '.join(differences)}")


def run(*argv, cwd=None, env=None, stdout=None, stderr=None):
    return subprocess.run(
        argv, cwd=cwd, env=env, check=True, stdout=stdout, stderr=stderr
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=("smoke", "pre-switch", "actual-product", "negative"))
    parser.add_argument("repo", type=Path)
    parser.add_argument("scratch", type=Path)
    parser.add_argument("patch", type=Path)
    parser.add_argument("subject", nargs="?")
    parser.add_argument("proof", nargs="?")
    parser.add_argument("--joined-product-tree")
    parser.add_argument("--joined-patch-sha256")
    parser.add_argument("--pre-switch-binding", type=Path)
    parser.add_argument("--pre-switch-binding-sha256")
    parser.add_argument("--static-only", action="store_true")
    args = parser.parse_args()
    repo = args.repo.resolve(strict=True)
    scratch = args.scratch.resolve(strict=True)
    patch = args.patch.resolve(strict=True)
    smoke = args.phase == "smoke"
    need(sha(patch.read_bytes()) == PATCH_SHA, "wrong successor patch bytes")
    need(scratch != repo and not scratch.is_relative_to(repo), "scratch must be outside the subject repository")
    clean_env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_") and k != "NODE_OPTIONS"}

    def git(*argv, env=clean_env):
        return run("git", "-C", str(repo), *argv, env=env, stdout=subprocess.PIPE).stdout

    def oid(expression):
        return git("rev-parse", "--verify", expression).decode().strip()

    def paths(before, after, *options, include=()):
        return git("diff", "--no-ext-diff", "--no-renames", "--name-only",
                   *options, before, after, "--", *include).decode().splitlines()

    def diff(before, after):
        return git("-c", "core.abbrev=40", "diff", "--no-ext-diff", "--no-textconv",
                   "--no-renames", "--full-index", "--binary", before, after, "--")

    need(oid(f"{FIRST}^{{tree}}") == FIRST_TREE, "wrong predecessor tree")
    temp = Path(tempfile.mkdtemp(prefix=f"{args.phase}.", dir=scratch))
    print(f"phase {args.phase} raw_artifacts {temp}", flush=True)
    idx = clean_env | {"GIT_INDEX_FILE": str(temp / "fragment.index")}
    git("read-tree", FIRST_TREE, env=idx)
    git("apply", "--cached", "--whitespace=error", str(patch), env=idx)
    fragment_tree = git("write-tree", env=idx).decode().strip()
    need(paths(FIRST_TREE, fragment_tree) == FRAGMENT_PATHS, "wrong Ship fragment inventory")
    fragment_entries = git("ls-tree", "--full-tree", fragment_tree, "--", *FRAGMENT_PATHS)
    tree = fragment_tree
    script_dir = Path(__file__).resolve().parent
    driver = (script_dir / "driver.mjs").read_bytes()
    paths_and_binding = (args.pre_switch_binding, args.pre_switch_binding_sha256)
    qualification = (args.subject, args.proof, args.joined_product_tree, args.joined_patch_sha256)
    def verify_joined():
        joined = args.joined_product_tree
        need(fullhex(joined) and fullhex(args.joined_patch_sha256, 64),
             "supply full immutable JOINED_PRODUCT_TREE and joined canonical patch SHA-256")
        need(oid(f"{joined}^{{tree}}") == joined, "JOINED_PRODUCT_TREE must itself be a tree")
        need(sha(diff(FIRST, joined)) == args.joined_patch_sha256,
             "wrong joined canonical FIRST-to-tree patch SHA-256")
        need(joined != fragment_tree, "JOINED_PRODUCT_TREE is only the standalone Ship fragment")
        need(git("ls-tree", "--full-tree", joined, "--", *FRAGMENT_PATHS) == fragment_entries,
             "joined tree does not preserve the six Ship fragment modes and blobs")
        print(f"joined_product_tree {joined} joined_patch_sha256 {args.joined_patch_sha256}")
        print(fragment_entries.decode(), end="")
        return joined

    if smoke:
        need(not any((*qualification[:2], *paths_and_binding, args.static_only)),
             "smoke does not accept qualification subjects or bindings")
        if any(qualification[2:]):
            tree = verify_joined()
    else:
        need(all(fullhex(x) for x in qualification[:2]), "supply full immutable SUBJECT and PROOF")
        joined = verify_joined()
        proof = args.proof
        proof_tree = oid(f"{proof}^{{tree}}")
        need(git("rev-list", "--parents", "-n1", proof).decode().split() == [proof, FIRST],
             "PROOF must be sole direct child of FIRST")
        changes = paths(FIRST, proof)
        need(changes and changes == paths(FIRST, proof, "--diff-filter=A")
             and all("src" not in Path(path).parts for path in changes),
             "PROOF is not additions-only outside src")
        need(not git("ls-tree", "--full-tree", joined, "--", *changes),
             "joined product contains temporary PROOF paths")
        need(git("show", f"{proof}:{HERE}/driver.mjs") == driver, "wrong driver bytes")
        need(git("show", f"{proof}:{HERE}/run.py") == Path(__file__).read_bytes(), "wrong runner bytes")
        print(f"proof {proof} tree {proof_tree} paths {json.dumps(changes)}")
        binding = {
            "base": FIRST,
            "proof": proof,
            "proof_tree": proof_tree,
            "joined_product_tree": joined,
            "joined_patch_sha256": args.joined_patch_sha256,
            "fragment_patch_sha256": PATCH_SHA,
            "format": "ship-admission-eligibility/v2",
        }

        def verify_projection(projection):
            need(oid(f"{projection}^{{tree}}") == projection, "pre-switch subject must itself be a tree")
            projected = paths(joined, projection)
            need(projected in ([], changes), "staged tree differs from approved joined tree beyond exact PROOF overlay")
            if projected:
                need(not paths(proof_tree, projection, include=changes),
                     "overlay is not the immutable PROOF bytes and modes")

        if args.phase == "pre-switch":
            need(not any(paths_and_binding), "pre-switch writes a new binding, not an input binding")
            tree = args.subject
            verify_projection(tree)
            binding["projection_tree"] = tree
        else:
            need(not args.static_only, "--static-only is for pre-switch inspection only")
            product = args.subject
            need(git("rev-list", "--parents", "-n1", product).decode().split() == [product, proof],
                 "PRODUCT must be sole direct child of PROOF")
            tree = oid(f"{product}^{{tree}}")
            need(tree == joined, "signed PRODUCT tree is not the approved joined tree")
            need(args.pre_switch_binding is not None and fullhex(args.pre_switch_binding_sha256, 64),
                 "supply the completed pre-switch binding and its SHA-256 from the reviewed pre-switch run")
            evidence = args.pre_switch_binding.read_bytes()
            need(sha(evidence) == args.pre_switch_binding_sha256, "wrong pre-switch binding SHA-256")
            recorded = json.loads(evidence)
            need(isinstance(recorded, dict), "invalid pre-switch binding shape")
            projection = recorded.pop("projection_tree", None)
            pre_streams = recorded.pop("streams", None)
            pre_contrasts = recorded.pop("contrasts", None)
            need(recorded == binding and fullhex(projection),
                 "pre-switch binding does not match the same joined tree, patch and PROOF")
            verify_projection(projection)
            check_streams(pre_streams, pre_contrasts)
            git("verify-commit", product)
            print(f"verified signed product {product} pre_switch_projection {projection} "
                  f"pre_switch_binding_sha256 {sha(evidence)}", flush=True)

    print(f"FIRST {FIRST} TREE {FIRST_TREE} successor_patch_sha256 {PATCH_SHA}")
    print(f"subject_tree {tree} fragment_tree {fragment_tree} driver_sha256 {sha(driver)}", flush=True)
    if args.static_only:
        print("static-only: no qualifying run, counts or binding")
        return 0
    node = subprocess.check_output(["node", "--version"], text=True, env=clean_env).strip()
    bun = subprocess.check_output(["bun", "--version"], text=True, env=clean_env).strip()
    need(node == "v24.11.0" and bun == "1.3.14", f"wrong runtime versions: {node=} {bun=}")
    need(oid(f"{tree}:bun.lock") == oid(f"{FIRST_TREE}:bun.lock") == "1a248feabae056a261ace0b3013fe39f9983a9a0",
         "wrong lockfile blob")
    print(f"runtime node={node} bun={bun} {git('--version').decode().strip()}", flush=True)

    roots = {}
    for i, (side, pin) in enumerate((("prior", FIRST_TREE), ("candidate", tree))):
        archive = temp / f"{side}.tar"
        git("archive", "--format=tar", f"--output={archive}", pin)
        root = temp / side
        root.mkdir()
        with tarfile.open(archive) as untar:
            untar.extractall(root, filter="data")
        archive.unlink()
        roots[side] = root
        for path, pattern in CALLS.items():
            blob = oid(f"{pin}:{path}")
            pinned = CHANGED.get(path.removeprefix(f"{SHIP}/"))
            if pinned:
                need(blob == pinned[i], f"{side}: wrong {path} source blob")
            print(f"source {side} {blob} {path}")
            for no, line in enumerate((root / path).read_text().splitlines(), 1):
                if re.search(pattern, line):
                    print(f"  {no}: {line.strip()}")
        if smoke:
            # Read-only reuse only for the bounded offline smoke, never for evidence.
            for relative in ("node_modules", f"{PKG}/node_modules"):
                (root / relative).symlink_to((repo / relative).resolve(strict=True), target_is_directory=True)
        else:
            run("bun", "install", "--frozen-lockfile", cwd=root, env=clean_env)
        for package, version in (("effect", "4.1.0"), ("xstate", "6.0.0-beta.5"), ("@xstate/effect", "1.0.0-beta.3")):
            installed = json.loads((root / PKG / "node_modules" / package / "package.json").read_bytes())["version"]
            need(installed == version, f"{side}: wrong {package} version: {installed}")
            print(f"{side} installed {package}={installed}")
        (root / PKG / "test/.ship-admission-eligibility.mjs").write_bytes(driver)

    def observe(side, op, count, mutant=""):
        root = roots[side]
        label = f"{side}.{op}.{count}.{mutant or 'unmutated'}"
        tape = temp / f"{label}.tsv"
        stderr = temp / f"{label}.stderr"
        command = ["node", "test/.ship-admission-eligibility.mjs", side, op, str(count), mutant]
        print(f"worker cwd={root / PKG} argv={json.dumps(command)}", flush=True)
        with tape.open("wb") as out, stderr.open("wb") as err:
            child = subprocess.run(command, cwd=root / PKG, env=clean_env, stdout=out, stderr=err)
        (temp / f"{label}.exit").write_text(f"{child.returncode}\n")
        if child.returncode != int(bool(mutant)):
            print(stderr.read_text(), file=sys.stderr)
            raise ValueError(f"{label}: wrong native exit {child.returncode}")
        lines = stderr.read_text().splitlines()
        need(len(lines) == (2 if count == 1 else 1), f"{label}: unexpected worker diagnostics: {lines}")
        summary = json.loads(lines[-1])
        need((summary["side"], summary["op"], summary["mutation"], summary["seed"],
              summary["entered"], summary["distinct"])
             == (side, op, mutant, SEED, count, count), f"wrong operation evidence: {summary}")
        data = tape.read_bytes()
        need(data.endswith(b"\n"), f"{label}: missing final line feed")
        rows = [line.split(b"\t") for line in data[:-1].split(b"\n")]
        need(len(rows) == count and all(len(row) == 6 and row[0] == op.encode()
             and row[1] == str(i).encode() and fullhex(row[3].decode(), 64)
             and fullhex(row[4].decode(), 64) for i, row in enumerate(rows)), f"{label}: malformed tape")
        input_hashes = [row[3] for row in rows]
        need(len(set(input_hashes)) == count, f"{label}: repeated entered tuple")
        if count == 1:
            need(sha(lines[0].encode()) == rows[0][4].decode(),
                 f"{label}: raw one-case observation does not match output column")
        observed = [json.loads(row[5]) for row in rows]
        if count > 1 and op == "queue":
            need(any(item.get("inboxKind") == "other" for item in observed),
                 f"{label}: no admitted other enqueue")
        if count > 1 and op == "sealedFor":
            bypasses = {row[2].decode() for row, item in zip(rows, observed, strict=True)
                        if item.get("malformedBypass") and item["parseCalls"] == 0}
            need({"cross-ship", "kickoff-after-tip", "finish-recheck", "recheck-step",
                  "recheck-wrong-tip"} <= bypasses, f"{label}: missing observed malformed parser bypass")
            need(any(item["parseCalls"] == 1 for item in observed),
                 f"{label}: no real kickoff parser observation")
        coverage = Counter(row[2].decode() for row in rows)
        outcome = Counter(
            f"{item.get('branch', item['states'][-1][0])}/replies="
            f"{sum(kind == 'reply' for kind, *_ in item['terminal'])}" for item in observed
        )
        need((coverage, outcome) == (summary["coverage"], summary["outcome"]),
             f"{label}: worker counts do not match raw tape observations")
        record = {
            "entered": len(rows), "distinct": len(set(input_hashes)), "seed": SEED,
            "native_exit": child.returncode, "coverage": dict(coverage), "outcome": dict(outcome),
            "input_sha256": sha(b"".join(item + b"\n" for item in input_hashes)),
            "output_sha256": sha(b"".join(row[4] + b"\n" for row in rows)),
            "schedule_sha256": sha(b"".join(row[2] + b"\t" + row[5] + b"\n" for row in rows)),
            "tape_sha256": sha(data),
        }
        print("ship_stream " + json.dumps({
            "operation": op, "side": side, "mutation": mutant, "tape": str(tape),
            "stderr": str(stderr), "exit": str(temp / f"{label}.exit"), "record": record,
        }, sort_keys=True), flush=True)
        return rows, summary, record

    def negatives(case_zero=None):
        contrasts = {}
        for op, mutant in MUTATIONS.items():
            (reference,), prior, left = observe("prior", op, 1)
            (unmutated,), actual, right = observe("candidate", op, 1)
            (changed,), negative, mutated = observe("candidate", op, 1, mutant)
            before, after = actual["witness"], negative["witness"]
            need(reference == unmutated and prior["witness"] == before,
                 f"{op}: unmutated case 0 did not match")
            if case_zero is not None:
                need(reference == case_zero[op], f"{op}: contrast inputs differ from positive case 0")
            need(reference[:4] == changed[:4] and reference[4] != changed[4],
                 f"{op}: negative did not diverge on case 0 with identical entered arguments")
            if mutant == "fifo":
                need(len(before["ahead"]) == 1 and before["ahead"] == after["ahead"]
                     and before["new"] == after["new"] and before["new"] not in before["ahead"]
                     and before["queue"] == [*before["ahead"], before["new"]]
                     and after["queue"] == [before["new"], *before["ahead"]],
                     "queue witness did not show a candidate-only FIFO reversal")
            else:
                need(before["intent"] == "CommitWrite" and before["status"] == "paused"
                     and before["reason"] == "The initial ship seal did not use its requested --scope."
                     and before["chain"] == [] and after["intent"] == "AttachSeal"
                     and after["status"] == "active"
                     and before["seal"] == after["seal"] and after["chain"] == [before["seal"]],
                     "scope witness did not show mismatch pause replaced by exact seal attachment")
            print(f"negative {op}/{mutant} case=0 input={reference[3].decode()} "
                  f"expected={reference[4].decode()} diverged={changed[4].decode()}")
            print("ship_contrast " + json.dumps({
                "operation": op, "mutation": mutant, "native_exit": mutated["native_exit"],
                "before": before, "after": after,
            }, sort_keys=True), flush=True)
            contrasts[op] = {"prior": left, "candidate": right, "mutated": mutated}
        return contrasts

    if args.phase == "negative":
        verify_replay(negatives(), pre_contrasts, "contrasts")
        print("ship_contrasts_match_pre_switch", flush=True)
        print(NEGATIVE, flush=True)
        return 1  # Required evidence exit; infrastructure/differential errors return 2 instead.

    count = 96 if smoke else FULL_COUNT
    streams = {}
    case_zero = {}
    for op in OPERATIONS:
        left, _, left_record = observe("prior", op, count)
        right, _, right_record = observe("candidate", op, count)
        mismatch = next((i for i, (a, b) in enumerate(zip(left, right, strict=True)) if a != b), None)
        need(mismatch is None, f"{op}: first differential at index {mismatch}; see exact tape in {temp}")
        print(f"equal {op} prior={len(left)} candidate={len(right)}", flush=True)
        streams[op] = {"prior": left_record, "candidate": right_record}
        case_zero[op] = left[0]
    if args.phase == "actual-product":
        verify_replay(streams, pre_streams, "streams")
        print("ship_streams_match_pre_switch", flush=True)
    else:
        contrasts = negatives(case_zero)
        print(NEGATIVE, flush=True)
    if args.phase == "pre-switch":
        check_streams(streams, contrasts)
        binding.update(streams=streams, contrasts=contrasts)
        path = temp / "pre-switch-binding.json"
        data = (json.dumps(binding, sort_keys=True) + "\n").encode()
        path.write_bytes(data)
        print(f"pre_switch_binding {path} sha256 {sha(data)}", flush=True)
    return 0


if __name__ == "__main__":
    try:
        status = main()
    except (ValueError, OSError, KeyError, subprocess.CalledProcessError, tarfile.TarError) as error:
        print(f"proof failed: {error}", file=sys.stderr)
        status = 2
    sys.exit(status)
