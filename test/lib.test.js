// Unit tests for the transcript parsing, the store and the summary call (Anthropic faked).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meetscribe-'));
process.env.MEETSCRIBE_DATA_DIR = dataDir;
process.env.ANTHROPIC_API_KEY = 'test-key';

const { parseTextTranscript, createSpeakerLabeller, isAudioFile } = require('../lib/transcribe');
const store = require('../lib/store');
const { generateSummary } = require('../lib/claude');

test('a plain transcript becomes speaker segments, with continuation lines joined', () => {
  const segments = parseTextTranscript('Ana: Let us start.\r\nwith the budget\nBogdan Pop: Agreed.\n\nNo speaker here');
  assert.deepEqual(segments, [
    { speaker: 'Ana', text: 'Let us start. with the budget', ts: 0 },
    { speaker: 'Bogdan Pop', text: 'Agreed. No speaker here', ts: 0 },
  ]);
});

test('WebVTT scaffolding is skipped and unlabeled text gets a default speaker', () => {
  const vtt = 'WEBVTT\n\n1\n00:00:01.000 --> 00:00:03.000\nHello everyone\n\n2\n00:00:04.000 --> 00:00:05.000\nIoana: Hi';
  assert.deepEqual(parseTextTranscript(vtt), [
    { speaker: 'Speaker 1', text: 'Hello everyone', ts: 0 },
    { speaker: 'Ioana', text: 'Hi', ts: 0 },
  ]);
  assert.deepEqual(parseTextTranscript(''), []);
});

test('machine speaker labels are renumbered in order of appearance, real names kept', () => {
  const label = createSpeakerLabeller();
  assert.equal(label('B'), 'Speaker 1');
  assert.equal(label('speaker_0'), 'Speaker 2');
  assert.equal(label('B'), 'Speaker 1');
  assert.equal(label('Maria'), 'Maria');
  assert.equal(label(null), 'Speaker 1');
  assert.equal(label('  '), 'Speaker 1');
});

test('audio files are recognised by extension or MIME type', () => {
  assert.ok(isAudioFile('call.M4A'));
  assert.ok(isAudioFile('blob', 'audio/webm'));
  assert.ok(isAudioFile('clip', 'video/mp4'));
  assert.ok(!isAudioFile('notes.txt', 'text/plain'));
  assert.ok(!isAudioFile(undefined, undefined));
});

test('the store keeps meetings newest first, tracks speakers and persists to disk', async () => {
  const a = await store.createMeeting({ title: 'Kickoff' });
  const b = await store.createMeeting({ title: 'Budget review', source: 'upload' });
  await store.appendSegment(a.id, { speaker: 'Ana', text: 'Deadline is Friday', ts: 3 });
  await store.appendSegment(a.id, { speaker: 'Ana', text: 'Then the demo', ts: 9 });
  await store.appendSegment(a.id, { speaker: 'Dan', text: 'OK', ts: 12 });
  await store.updateMeeting(b.id, {
    summary: { summary: 'We cut costs.', actionItems: [{ task: 'Send invoice', owner: 'Dan', due: 'Monday' }] },
    status: 'done',
  });

  const list = await store.listMeetings();
  assert.deepEqual(list.map((m) => m.title).slice(0, 2), ['Budget review', 'Kickoff']);
  const kickoff = list.find((m) => m.id === a.id);
  assert.deepEqual(kickoff.speakers, ['Ana', 'Dan']);
  assert.equal(kickoff.segmentCount, 3);
  assert.equal(list.find((m) => m.id === b.id).actionItemCount, 1);

  const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'meetings.json'), 'utf8'));
  assert.equal(onDisk.meetings.length, 2);
  assert.equal(await store.appendSegment('missing', { text: 'x' }), null);
  assert.equal(await store.updateMeeting('missing', {}), null);
});

test('search matches titles, summaries, action items and the transcript, case-insensitively', async () => {
  const titles = async (q) => (await store.listMeetings({ q })).map((m) => m.title);
  assert.deepEqual(await titles('FRIDAY'), ['Kickoff']);
  assert.deepEqual(await titles('invoice'), ['Budget review']);
  assert.deepEqual(await titles('dan'), ['Budget review', 'Kickoff']);
  assert.deepEqual(await titles('nothing like this'), []);
});

test('deleting removes the meeting and reports whether it existed', async () => {
  const m = await store.createMeeting({});
  assert.equal(m.title, 'Untitled meeting');
  assert.equal(await store.deleteMeeting(m.id), true);
  assert.equal(await store.deleteMeeting(m.id), false);
  assert.equal(await store.getMeeting(m.id), null);
});

function fakeAnthropic(reply) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(JSON.parse(init.body));
    const { status = 200, text } = reply;
    const body = status === 200 ? JSON.stringify({ content: [{ type: 'text', text }] }) : text;
    return new Response(body, { status });
  };
  return calls;
}

test('a summary reply is normalised: bad action items dropped, missing lists empty', async () => {
  const calls = fakeAnthropic({
    text: '```json\n' + JSON.stringify({
      title: 'Kickoff', summary: 'Plan agreed.', keyPoints: ['a'],
      actionItems: [{ task: 'Write spec', owner: 'Ana' }, { owner: 'nobody' }, null],
      topics: 'not a list',
    }) + '\n```',
  });
  const s = await generateSummary([{ speaker: 'Ana', text: 'Write the spec.' }], 'final');
  assert.deepEqual(s.actionItems, [{ task: 'Write spec', owner: 'Ana', due: '' }]);
  assert.deepEqual(s.decisions, []);
  assert.deepEqual(s.topics, []);
  assert.equal(s.mode, 'final');
  assert.equal(s.truncated, false);
  assert.equal(calls[0].max_tokens, 2000);
  assert.equal(calls[0].messages[0].content, 'Meeting transcript:\n\nAna: Write the spec.');
});

test('a long transcript keeps its most recent part for the rolling summary', async () => {
  const calls = fakeAnthropic({ text: '{"summary":"ok"}' });
  const segments = Array.from({ length: 3000 }, (_, i) => ({ speaker: 'S', text: `line ${i} ` + 'x'.repeat(10) }));
  const s = await generateSummary(segments, 'live');
  assert.equal(s.truncated, true);
  assert.equal(calls[0].max_tokens, 1200);
  assert.match(calls[0].messages[0].content, /line 2999 x+$/);
  assert.doesNotMatch(calls[0].messages[0].content, /line 0 /);
});

test('empty transcripts, unparsable replies and API errors raise errors with a status', async () => {
  await assert.rejects(generateSummary([], 'live'), { status: 400 });
  fakeAnthropic({ text: 'not json' });
  await assert.rejects(generateSummary([{ text: 'hi' }]), { status: 502, details: 'not json' });
  fakeAnthropic({ status: 429, text: 'rate limited' });
  await assert.rejects(generateSummary([{ text: 'hi' }]), { status: 502, details: 'rate limited' });
});
