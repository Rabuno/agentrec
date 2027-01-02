const [answerBytes, exitCode] = process.argv.slice(2).map(Number);

process.stdin.once('data', (line) => {
  if (!answerBytes) process.exit(exitCode);
  const { id } = JSON.parse(line.toString());
  const answer = JSON.stringify({ jsonrpc: '2.0', id, result: { text: 'x'.repeat(answerBytes) } });
  process.stdout.write(`${answer}\n`, () => process.exit(exitCode));
});
