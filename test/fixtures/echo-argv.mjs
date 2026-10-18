// Prints the argv it was given as JSON, so a test can compare the bytes a program really
// receives after cmd.exe and a `.cmd` shim have both had a go at the command line.
process.stdout.write(JSON.stringify(process.argv.slice(2)) + "\n");
