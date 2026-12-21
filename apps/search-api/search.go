package main

import (
	"fmt"
	"sort"
	"strings"
	"unicode/utf16"

	"github.com/iskWang/taiwanhaul/apps/search-api/api"
	"github.com/oapi-codegen/runtime/types"
	"github.com/uptrace/bun"
)

type searchRow struct {
	bun.BaseModel `bun:"table:products,alias:p"`
	ID            string `bun:"id"`
	Brand         string `bun:"brand"`
	Name          string `bun:"name"`
	Model         string `bun:"model"`
	Category      string `bun:"category"`
	VariantID     string `bun:"variant_id"`
	VariantName   string `bun:"variant_name"`
	ExactMatch    bool   `bun:"-"`
	Score         int    `bun:"-"`
}

func validateQuery(q string) (string, error) {
	q = strings.TrimSpace(q)
	if q == "" || len(utf16.Encode([]rune(q))) > 200 {
		return q, errInvalidQuery
	}
	return q, nil
}

var errInvalidQuery = fmt.Errorf("invalid query")

func parseTerms(input string) map[string]string {
	terms := make(map[string]string)
	for _, line := range strings.Split(input, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 2 {
			terms[foldSearchText(fields[0])] = fields[1]
		}
	}
	return terms
}
func dictionaryTerms(query string, dictionary map[string]string) []string {
	seen := make(map[string]bool)
	var result []string
	for _, word := range strings.Fields(query) {
		if chinese, ok := dictionary[foldSearchText(word)]; ok && !seen[chinese] {
			seen[chinese] = true
			result = append(result, chinese)
		}
	}
	return result
}
func chineseTerms(query, normalized string, results []api.Product, aliases map[string]string, found []string) []string {
	if containsHan(query) {
		if normalized != "" {
			return []string{normalized}
		}
		return []string{query}
	}
	seen := make(map[string]bool)
	terms := make([]string, 0, 4)
	products := make(map[string]bool)
	for _, result := range results {
		if products[result.Id] {
			continue
		}
		products[result.Id] = true
		if len(products) > 3 {
			break
		}
		if alias := aliases[result.Id]; alias != "" && !seen[alias] {
			seen[alias] = true
			terms = append(terms, alias)
		}
	}
	for _, term := range found {
		if !seen[term] {
			seen[term] = true
			terms = append(terms, term)
		}
	}
	if len(terms) == 0 {
		return []string{query}
	}
	return terms
}
// foldSearchText folds ASCII A-Z and all Vietnamese uppercase/lowercase
// diacritic letters to lowercase ASCII, and strips Latin combining marks
// (U+0300..U+036F) only when following a folded ASCII Latin letter.
// Non-ASCII non-Vietnamese characters (e.g. Han, Thai, Cyrillic, İ, K, Ñ)
// are preserved verbatim so SQL GLOB pre-filtering has an exact closed
// equivalence set with foldSearchText.
func foldSearchText(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	prevLatin := false
	for _, r := range s {
		if prevLatin && r >= 0x0300 && r <= 0x036F {
			continue
		}
		folded := foldVietnameseRune(r)
		b.WriteRune(folded)
		prevLatin = folded >= 'a' && folded <= 'z'
	}
	return b.String()
}

func foldVietnameseRune(r rune) rune {
	if r >= 'A' && r <= 'Z' {
		return r + ('a' - 'A')
	}
	switch r {
	case 'à', 'á', 'ả', 'ã', 'ạ', 'ă', 'ằ', 'ắ', 'ẳ', 'ẵ', 'ặ', 'â', 'ầ', 'ấ', 'ẩ', 'ẫ', 'ậ',
		'À', 'Á', 'Ả', 'Ã', 'Ạ', 'Ă', 'Ằ', 'Ắ', 'Ẳ', 'Ẵ', 'Ặ', 'Â', 'Ầ', 'Ấ', 'Ẩ', 'Ẫ', 'Ậ':
		return 'a'
	case 'đ', 'Đ':
		return 'd'
	case 'è', 'é', 'ẻ', 'ẽ', 'ẹ', 'ê', 'ề', 'ế', 'ể', 'ễ', 'ệ',
		'È', 'É', 'Ẻ', 'Ẽ', 'Ẹ', 'Ê', 'Ề', 'Ế', 'Ể', 'Ễ', 'Ệ':
		return 'e'
	case 'ì', 'í', 'ỉ', 'ĩ', 'ị',
		'Ì', 'Í', 'Ỉ', 'Ĩ', 'Ị':
		return 'i'
	case 'ò', 'ó', 'ỏ', 'õ', 'ọ', 'ô', 'ồ', 'ố', 'ổ', 'ỗ', 'ộ', 'ơ', 'ờ', 'ớ', 'ở', 'ỡ', 'ợ',
		'Ò', 'Ó', 'Ỏ', 'Õ', 'Ọ', 'Ô', 'Ồ', 'Ố', 'Ổ', 'Ỗ', 'Ộ', 'Ơ', 'Ờ', 'Ớ', 'Ở', 'Ỡ', 'Ợ':
		return 'o'
	case 'ù', 'ú', 'ủ', 'ũ', 'ụ', 'ư', 'ừ', 'ứ', 'ử', 'ữ', 'ự',
		'Ù', 'Ú', 'Ủ', 'Ũ', 'Ụ', 'Ư', 'Ừ', 'Ứ', 'Ử', 'Ữ', 'Ự':
		return 'u'
	case 'ỳ', 'ý', 'ỷ', 'ỹ', 'ỵ',
		'Ỳ', 'Ý', 'Ỷ', 'Ỹ', 'Ỵ':
		return 'y'
	default:
		return r
	}
}

func foldUniqueTerms(terms ...string) []string {
	seen := make(map[string]bool, len(terms))
	var out []string
	for _, term := range terms {
		folded := foldSearchText(strings.TrimSpace(term))
		if folded != "" && !seen[folded] {
			seen[folded] = true
			out = append(out, folded)
		}
	}
	return out
}

func matchFieldScore(foldedField, foldedTerm string, exactW, prefixW, subW int) int {
	if foldedField == "" || foldedTerm == "" {
		return 0
	}
	if foldedField == foldedTerm {
		return exactW
	}
	if strings.HasPrefix(foldedField, foldedTerm) {
		return prefixW
	}
	if strings.Contains(foldedField, foldedTerm) {
		return subW
	}
	return 0
}

func bestFieldScore(rawField string, directTerms, dictTerms []string, exactW, prefixW, subW int) int {
	folded := foldSearchText(rawField)
	if folded == "" {
		return 0
	}
	best := 0
	for _, term := range directTerms {
		if s := matchFieldScore(folded, term, exactW, prefixW, subW); s > best {
			best = s
		}
	}
	for _, term := range dictTerms {
		if s := matchFieldScore(folded, term, exactW/2, prefixW/2, subW/2); s > best {
			best = s
		}
	}
	return best
}

// nfdCombiningGlob matches any field containing a Latin combining diacritical
// mark (U+0300..U+036F) using only leading/trailing wildcards so rare NFD-stored
// DB values are forwarded to Go for exact folded matching without introducing
// interior wildcards into query GLOB patterns.
const nfdCombiningGlob = "*[\u0300-\u036f]*"

// globPatternForFoldedTerm builds a bounded SQLite GLOB pre-filter pattern with
// ONLY leading and trailing '*' wildcards (no interior '*', preventing
// exponential GLOB backtracking). Its character classes are an exact 1-to-1
// inverse of foldVietnameseRune.
func globPatternForFoldedTerm(folded string) string {
	var b strings.Builder
	b.WriteByte('*')
	count := 0
	for _, r := range folded {
		if count >= 64 {
			break
		}
		count++
		switch r {
		case 'a':
			b.WriteString("[aAàáảãạăằắẳẵặâầấẩẫậÀÁẢÃẠĂẰẮẲẴẶÂẦẤẨẪẬ]")
		case 'd':
			b.WriteString("[dDđĐ]")
		case 'e':
			b.WriteString("[eEèéẻẽẹêềếểễệÈÉẺẼẸÊỀẾỂỄỆ]")
		case 'i':
			b.WriteString("[iIìíỉĩịÌÍỈĨỊ]")
		case 'o':
			b.WriteString("[oOòóỏõọôồốổỗộơờớởỡợÒÓỎÕỌÔỒỐỔỖỘƠỜỚỞỠỢ]")
		case 'u':
			b.WriteString("[uUùúủũụưừứửữựÙÚỦŨỤƯỪỨỬỮỰ]")
		case 'y':
			b.WriteString("[yYỳýỷỹỵỲÝỶỸỴ]")
		case '*', '?', '[':
			b.WriteByte('[')
			b.WriteRune(r)
			b.WriteByte(']')
		default:
			if r >= 'a' && r <= 'z' {
				b.WriteByte('[')
				b.WriteRune(r)
				b.WriteRune(r - ('a' - 'A'))
				b.WriteByte(']')
			} else {
				b.WriteRune(r)
			}
		}
	}
	b.WriteByte('*')
	return b.String()
}

// scoreSearchRow computes whether a direct query term exactly matches a core
// identity field (name, model, or alias) and a weighted Best Match relevance
// score across name, model, aliases, brand, variant, and category.
// Returns (false, 0) when no field matches.
func scoreSearchRow(row searchRow, aliases, directTerms, dictTerms []string) (bool, int) {
	nameScore := bestFieldScore(row.Name, directTerms, dictTerms, 1000, 650, 450)
	modelScore := bestFieldScore(row.Model, directTerms, dictTerms, 950, 550, 350)
	brandScore := bestFieldScore(row.Brand, directTerms, dictTerms, 800, 500, 320)
	variantScore := bestFieldScore(row.VariantName, directTerms, dictTerms, 500, 320, 220)
	categoryScore := bestFieldScore(row.Category, directTerms, dictTerms, 300, 200, 120)

	aliasScore := 0
	for _, alias := range aliases {
		if s := bestFieldScore(alias, directTerms, dictTerms, 900, 550, 380); s > aliasScore {
			aliasScore = s
		}
	}

	exactMatch := nameScore == 1000 || modelScore == 950 || aliasScore == 900
	return exactMatch, nameScore + modelScore + aliasScore + brandScore + variantScore + categoryScore
}

func validLocale(s string) bool {
	switch s {
	case "en", "zh-TW", "zh-CN", "th", "vi", "ms", "fil":
		return true
	}
	return false
}
func validMarket(s string) bool {
	switch s {
	case "SG", "MY", "TH", "VN", "PH":
		return true
	}
	return false
}
func datePtr(s *string) *types.Date {
	if s == nil {
		return nil
	}
	var d types.Date
	if d.UnmarshalText([]byte(*s)) != nil {
		return nil
	}
	return &d
}
func sortSearchRows(rows []searchRow) {
	sort.Slice(rows, func(i, j int) bool {
		a, b := rows[i], rows[j]
		if a.ExactMatch != b.ExactMatch {
			return a.ExactMatch
		}
		if a.Score != b.Score {
			return a.Score > b.Score
		}
		if a.ID != b.ID {
			return a.ID < b.ID
		}
		return a.VariantID < b.VariantID
	})
}
