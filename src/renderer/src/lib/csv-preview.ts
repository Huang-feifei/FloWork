const MAX_ROWS = 200;
const MAX_COLUMNS = 40;
const MAX_CELL_CHARS = 2048;

export interface CsvPreview {
	rows: string[][];
	columnCount: number;
	limited: boolean;
}

/** Read bounded display data, not spreadsheet formulas. The first row is data too. */
export function parseCsvPreview(source: string): CsvPreview | null {
	const text = source.replace(/^\uFEFF/, "");
	const rows: string[][] = [];
	let row: string[] = [];
	let value = "";
	let mode: "start" | "plain" | "quoted" | "closed" = "start";
	let columnCount = 0;
	let limited = false;
	const add = (character: string) => {
		if (value.length < MAX_CELL_CHARS) value += character;
		else limited = true;
	};
	const finishCell = () => {
		if (row.length < MAX_COLUMNS) row.push(value);
		else limited = true;
		value = "";
		mode = "start";
	};
	const finishRow = () => {
		finishCell();
		columnCount = Math.max(columnCount, row.length);
		rows.push(row);
		row = [];
	};

	for (let i = 0; i < text.length; i++) {
		if (rows.length >= MAX_ROWS) { limited = true; break; }
		const character = text[i]!;
		if (mode === "quoted") {
			if (character !== '"') add(character);
			else if (text[i + 1] === '"') { add('"'); i++; }
			else mode = "closed";
			continue;
		}
		if (character === ",") finishCell();
		else if (character === "\n" || character === "\r") {
			if (character === "\r" && text[i + 1] === "\n") i++;
			finishRow();
		} else if (mode === "closed") return null;
		else if (character === '"') {
			if (mode !== "start") return null;
			mode = "quoted";
		} else { add(character); mode = "plain"; }
	}
	if (mode === "quoted") return null;
	if (row.length || mode !== "start") finishRow();
	return { rows, columnCount, limited };
}
