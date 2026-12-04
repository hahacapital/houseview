/**
 * Formula citations (`- 2,345.67 美元：\`<ref>\` × 10%`) are parsed by the
 * shared parser in core; these are the names the grader uses.
 */
export {
	type CitationFormula as Formula,
	evalCitationFormula as evalFormula,
	formulaRefs,
	parseCitationFormula as parseFormula,
} from "@houseview/core";
