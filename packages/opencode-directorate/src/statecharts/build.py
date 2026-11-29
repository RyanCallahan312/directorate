"""Render the ranked Mermaid sources into the offline walkthrough."""

from base64 import b64encode
from html import escape
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
from xml.etree import ElementTree
import sys


HERE = Path(__file__).resolve().parent
BANDS = [
    (
        1,
        "core",
        "Core handoffs",
        "u3",
        "Ship submission and turn attribution, the single-server lease, the pair journal, and dispatch settlement: where a wrong transition can strand work or lose durable state.",
    ),
    (
        5,
        "review",
        "Review lifecycle",
        "u1",
        "Filing and its epilogue, the Binding actor's custody changes, the Review actor's unattended work, and how sessions resolve their active seal.",
    ),
    (
        9,
        "coordination",
        "Records and Ship",
        "u2",
        "Retention, staged capture generations, Ship-to-review attachment, child notices, the Station's event tap, and stop limits.",
    ),
    (
        15,
        "evidence",
        "Settings and evidence",
        "u4",
        "Settings writes and dialogs, the frozen settings line, panel seats, ledger verdicts, region receipts, the observing wait, host probes, obligations, and the budget clock.",
    ),
    (
        25,
        "resources",
        "Resources and local state",
        "u5",
        "ZIP staging, child-process drains, keyed permits, the Station's activation lifecycle, and the local diff scanner.",
    ),
    (
        30,
        "machines",
        "Live machines",
        "u3",
        "The Review and Ship actors whole, the Mailroom's ask, the Pump, the activation, the lease holding, and the observer: how a command reaches the one live writer of its aggregate, how a writer is handed over, when an activation takes commands, how the process holds the server lease, and how a reader follows a review across its writers.",
    ),
]

def rich(text):
    """HTML-escape prose and render inline backtick spans as <code>."""
    escaped = escape(text)
    return re.sub(r"`([^`]+)`", r"<code>\1</code>", escaped)


# One citation: `path#L10-L40@anchor`, or `path#L10-L40@"an anchor with spaces"`. The anchor is text that must occur
# inside the cited lines (a symbol, a state key, or a fragment of a test's title), so a range that drifts off what it
# cites fails the build instead of pointing at other code. `test/statecharts-citations.test.ts` applies the same rule.
CITATION = re.compile(
    r'(?P<path>[^\s#@"]+)#L(?P<start>\d+)-L(?P<end>\d+)@(?:"(?P<quoted>[^"]+)"|(?P<bare>[^\s"]+))'
)


def citations(entries):
    """The citations of one `%% Source:` or `%% Tests:` field; anything else in it is an error."""
    found = list(CITATION.finditer(entries))
    rest = CITATION.sub("", entries)
    if rest.strip() or not found:
        raise ValueError(
            f"Not a citation (want path#L10-L40@anchor or path#L10-L40@\"some anchor\"): {rest.strip() or entries}"
        )
    return [
        (m["path"], int(m["start"]), int(m["end"]), m["quoted"] or m["bare"])
        for m in found
    ]


def references(entries, folder, chart_name):
    links = []
    for name, start, end, anchor in citations(entries):
        cited = f"{name}#L{start}-L{end}"
        lines = (HERE / folder / name).read_text().splitlines()
        if not 0 < start <= end <= len(lines):
            raise ValueError(f"{chart_name}: {cited} is outside the file ({len(lines)} lines)")
        if not any(anchor in line for line in lines[start - 1 : end]):
            now = [str(i) for i, line in enumerate(lines, 1) if anchor in line]
            where = f"it is on line {', '.join(now)} now" if now else "it is nowhere in the file"
            raise ValueError(f"{chart_name}: {cited} does not contain its anchor {anchor!r}: {where}")
        href = escape(f"{folder}/{cited}", quote=True)
        links.append(f'<a href="{href}">{escape(name)}:{start}–{end}</a>')
    return ", ".join(links)


def chart(source, renderer, scratch, rank, unit):
    raw = source.read_text()
    if not source.name.startswith(f"{rank:02}-"):
        raise ValueError(f"Missing chart {rank:02} before {source.name}")
    fields = dict(re.findall(r"^\s*%% (\w+): (.+)$", raw, re.M))
    code = "\n".join(line for line in raw.splitlines() if not line.lstrip().startswith("%%"))
    cited = references(fields["Source"], "..", source.name)
    tested = references(fields["Tests"], "../../test", source.name)
    svg = scratch / source.with_suffix(".svg").name
    subprocess.run(
        ["sh", str(renderer), "render", str(source), "--out", str(svg)],
        check=True,
        stdout=subprocess.DEVNULL,
    )
    payload = svg.read_bytes()
    drawing = ElementTree.fromstring(payload)
    edges = sum(
        "pele-transition" in element.get("class", "").split() for element in drawing.iter()
    )
    if not edges or edges != sum("-->" in line for line in code.splitlines()):
        raise ValueError(f"{source.name}: unexpected transition count in SVG")
    title = escape(fields["Title"])
    slug = source.stem
    image = b64encode(payload).decode("ascii")
    width, height = int(drawing.get("width")), int(drawing.get("height"))
    return (
        f'<a href="#{slug}"><span class="rank-num">{rank:02}</span><span>{title}</span></a>',
        f"""
      <article class="chart-card {unit}" id="{slug}" aria-labelledby="h-{slug}">
        <div class="chart-head">
          <div class="chart-title-row">
            <span class="chart-rank" aria-hidden="true">{rank:02}</span>
            <h3 id="h-{slug}">{title}</h3>
          </div>
          <p class="chart-summary">{rich(fields["See"])}</p>
        </div>
        <figure class="diagram-figure">
          <div class="diagram-bar">
            <span class="diagram-meta">{width} × {height} px</span>
            <div class="diagram-actions">
              <button type="button" class="zoom-btn" data-zoom aria-pressed="false">Actual size (100%)</button>
              <a class="mmd-link" href="{escape(source.name, quote=True)}">Mermaid source</a>
            </div>
          </div>
          <div class="diagram-viewport" tabindex="0" role="region" aria-label="{title} statechart">
            <img width="{width}" height="{height}" alt="{title} statechart. Open {escape(source.name, quote=True)} for the Mermaid text."
                 src="data:image/svg+xml;base64,{image}">
          </div>
        </figure>
        <div class="chart-notes">
          <div class="note-box note-owns">
            <h4>State ownership</h4>
            <p>{rich(fields["Owns"])}</p>
          </div>
          <div class="note-box note-rule">
            <h4>Rule to preserve</h4>
            <p>{rich(fields["Rule"])}</p>
          </div>
          <div class="note-box note-question">
            <h4>Unverified question</h4>
            <p>{rich(fields["Question"])}</p>
          </div>
        </div>
        <footer class="chart-citations">
          <p><strong>Source:</strong> {cited}</p>
          <p><strong>Inspected tests (not run):</strong> {tested}</p>
        </footer>
      </article>""",
    )


def main(renderer, explain, check):
    with TemporaryDirectory(prefix="directorate-charts-") as temporary:
        scratch = Path(temporary)
        sources = sorted(HERE.glob("[0-9][0-9]-*.mmd"))
        if not sources or len(sources) < BANDS[-1][0]:
            raise ValueError("Ranked chart inventory is incomplete")

        band_ranges = list(
            zip(BANDS, [band[0] for band in BANDS[1:]] + [len(sources) + 1])
        )
        unit_by_rank = {}
        for (start, _slug, _title, unit, _desc), end in band_ranges:
            for r in range(start, end):
                unit_by_rank[r] = unit

        # Every chart's citations first, so a stale one fails before anything is rendered.
        for source in sources:
            fields = dict(re.findall(r"^\s*%% (\w+): (.+)$", source.read_text(), re.M))
            references(fields["Source"], "..", source.name)
            references(fields["Tests"], "../../test", source.name)

        charts = [
            chart(source, renderer, scratch, rank, unit_by_rank[rank])
            for rank, source in enumerate(sources, 1)
        ]

        groups, index, nav = [], [], []
        for (start, slug, title, unit, desc), end in band_ranges:
            rows = charts[start - 1 : end - 1]
            span = f"{start:02}–{end - 1:02}"
            nav.append(f'<a href="#{slug}">{escape(title)}</a>')
            index.append(
                f"""<li class="band-card {unit}">
          <div class="band-card-head">
            <a class="band-card-title" href="#{slug}">{escape(title)}</a>
            <span class="band-range">{span}</span>
          </div>
          <ul class="band-links">"""
                + "".join(f"<li>{link}</li>" for link, _ in rows)
                + "</ul></li>"
            )
            groups.append(
                f"""<section class="band-section {unit}" id="{slug}">
        <div class="band-head">
          <div>
            <p class="band-kicker">Charts {span}</p>
            <h2>{escape(title)}</h2>
            <p class="band-desc">{escape(desc)}</p>
          </div>
          <a class="back-top" href="#inventory">↑ Directory</a>
        </div>
        <div class="chart-list">"""
                + "".join(body for _, body in rows)
                + "</div></section>"
            )

        page = scratch / "page.src.html"
        template = (HERE / "walkthrough.html.in").read_text()
        page.write_text(
            template.replace("@COUNT@", str(len(charts)))
            .replace("@NAV@", "\n".join(nav))
            .replace("@INDEX@", "\n".join(index))
            .replace("@CHARTS@", "\n".join(groups))
        )
        published = HERE / "index.html"
        output = scratch / "index.html" if check else published
        subprocess.run(
            [
                sys.executable,
                str(explain / "scripts/figures.py"),
                "inline",
                str(page),
                str(output),
            ],
            check=True,
        )
        subprocess.run(
            ["bun", "run", "oxfmt", "--config", "oxfmt.config.ts", str(output)],
            cwd=HERE.parents[3], check=True
        )
        if check and (not published.is_file() or published.read_bytes() != output.read_bytes()):
            sys.exit(f"Stale {published}: rebuild the statechart atlas")


if __name__ == "__main__":
    if len(sys.argv) != 3 and not (len(sys.argv) == 4 and sys.argv[3] == "--check"):
        sys.exit(
            "Usage: python3 build.py PATH/TO/stately-check PATH/TO/explain-domain [--check]"
        )
    main(*(Path(arg).expanduser().resolve() for arg in sys.argv[1:3]), len(sys.argv) == 4)
