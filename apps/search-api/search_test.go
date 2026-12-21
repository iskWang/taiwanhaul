package main

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"unicode"

	"github.com/iskWang/taiwanhaul/apps/search-api/api"
	"github.com/uptrace/bun"
	"github.com/uptrace/bun/dialect/sqlitedialect"
	_ "modernc.org/sqlite"
)

func TestValidateQuery(t *testing.T) {
	for _, tc := range []struct {
		input string
		valid bool
	}{
		{"  pineapple  ", true}, {"", false}, {"   ", false}, {strings.Repeat("a", 200), true}, {strings.Repeat("a", 201), false}, {strings.Repeat("😀", 100), true}, {strings.Repeat("😀", 101), false},
	} {
		got, err := validateQuery(tc.input)
		if (err == nil) != tc.valid {
			t.Fatalf("validateQuery(%q): err=%v", tc.input, err)
		}
		if tc.valid && got != strings.TrimSpace(tc.input) {
			t.Fatalf("query=%q", got)
		}
	}
}

func TestDictionaryAndSearchTerms(t *testing.T) {
	dictionary := parseTerms("tea 茶\ntrà 茶\ngift 伴手禮\n")
	if got := dictionaryTerms("TEA gift", dictionary); !reflect.DeepEqual(got, []string{"茶", "伴手禮"}) {
		t.Fatalf("dictionaryTerms=%v", got)
	}
	if got := dictionaryTerms("tra", dictionary); !reflect.DeepEqual(got, []string{"茶"}) {
		t.Fatalf("diacritic-free Vietnamese dictionaryTerms=%v", got)
	}
	if got := dictionaryTerms("TRÀ", dictionary); !reflect.DeepEqual(got, []string{"茶"}) {
		t.Fatalf("uppercase Vietnamese dictionaryTerms=%v", got)
	}
	if got := dictionaryTerms("banh dua", dictionary); len(got) != 0 {
		t.Fatalf("dictionaryTerms=%v", got)
	}
	svc := newSearchService(nil)
	for _, tc := range []struct {
		q    string
		want []string
	}{
		{"tea", []string{"茶"}},
		{"zzzz", []string{"zzzz"}},
		{"鳳梨酥", []string{"鳳梨酥"}},
		{"凤梨酥", []string{"鳳梨酥"}},
		{"红烧牛肉泡面", []string{"紅燒牛肉泡麵"}},
		{"乌龙", []string{"烏龍"}},
		{"面膜", []string{"面膜"}},
	} {
		normalized := svc.s2tw.Convert(tc.q)
		if got := chineseTerms(tc.q, normalized, nil, nil, dictionaryTerms(tc.q, dictionary)); !reflect.DeepEqual(got, tc.want) {
			t.Fatalf("chineseTerms(%q)=%v, want %v", tc.q, got, tc.want)
		}
	}
	products := []api.Product{{Id: "p1"}, {Id: "p1"}, {Id: "p2"}}
	aliases := map[string]string{"p1": "鳳梨酥", "p2": "鳳梨酥禮盒"}
	if got := chineseTerms("pineapple", "pineapple", products, aliases, nil); !reflect.DeepEqual(got, []string{"鳳梨酥", "鳳梨酥禮盒"}) {
		t.Fatalf("alias terms=%v", got)
	}
}

func TestSearchRowOrderAcrossAliases(t *testing.T) {
	// Product "Pineapple Cake Box" has aliases "pineapple cake" and "bánh dứa".
	// Higher Best Match score must sort first; equal scores tie-break by ID then VariantID.
	directTerms := foldUniqueTerms("bánh dứa")
	rows := []searchRow{
		{ID: "p1", Name: "Another Product", VariantID: "v2", Category: "bánh dứa gift"},
		{ID: "p2", Name: "Pineapple Cake Box", VariantID: "v1"},
	}
	rows[0].ExactMatch, rows[0].Score = scoreSearchRow(rows[0], nil, directTerms, nil)
	rows[1].ExactMatch, rows[1].Score = scoreSearchRow(rows[1], []string{"pineapple cake", "bánh dứa"}, directTerms, nil)
	sortSearchRows(rows)
	if rows[0].ID != "p2" || !rows[0].ExactMatch || rows[0].Score <= rows[1].Score {
		t.Fatalf("exact alias match not first: %+v", rows)
	}
	if rows[1].ID != "p1" {
		t.Fatalf("row order=%+v", rows)
	}
}

func TestFoldSearchText(t *testing.T) {
	for _, tc := range []struct {
		input string
		want  string
	}{
		{"bánh dứa", "banh dua"},
		{"BÁNH DỨA", "banh dua"},
		{"kẹo nougat", "keo nougat"},
		{"Đà Nẵng", "da nang"},
		{"trà", "tra"},
		{"TRÀ", "tra"},
		// NFD decomposed Vietnamese ("bánh dứa" with combining marks)
		{"ba\u0301nh du\u031b\u0301a", "banh dua"},
		// Non-Latin scripts (Han, Thai combining marks, Cyrillic + combining acute) and standalone combining marks stay intact
		{"鳳梨酥", "鳳梨酥"},
		{"พายสับปะรด", "พายสับปะรด"},
		{"я\u0301", "я\u0301"},
		{"\u0301", "\u0301"},
	} {
		if got := foldSearchText(tc.input); got != tc.want {
			t.Fatalf("foldSearchText(%q)=%q, want %q", tc.input, got, tc.want)
		}
	}
}

func TestBestMatchWeightedScoring(t *testing.T) {
	direct := foldUniqueTerms("oolong")
	exactNameFlag, exactName := scoreSearchRow(searchRow{Name: "Oolong"}, nil, direct, nil)
	exactModelFlag, exactModel := scoreSearchRow(searchRow{Name: "Tea Tin", Model: "Oolong"}, nil, direct, nil)
	exactAliasFlag, exactAlias := scoreSearchRow(searchRow{Name: "Tea Tin"}, []string{"Oolong"}, direct, nil)
	exactBrandFlag, exactBrand := scoreSearchRow(searchRow{Brand: "Oolong", Name: "Tea Tin"}, nil, direct, nil)
	_, prefixName := scoreSearchRow(searchRow{Name: "Oolong Reserve"}, nil, direct, nil)
	_, exactVariant := scoreSearchRow(searchRow{Name: "Tea Tin", VariantName: "Oolong"}, nil, direct, nil)
	_, subName := scoreSearchRow(searchRow{Name: "High Mountain Oolong Tea"}, nil, direct, nil)
	_, exactCategory := scoreSearchRow(searchRow{Name: "Tea Tin", Category: "oolong"}, nil, direct, nil)
	_, dictOnlyName := scoreSearchRow(searchRow{Name: "高山茶"}, nil, foldUniqueTerms("tea"), foldUniqueTerms("茶"))

	if !exactNameFlag || !exactModelFlag || !exactAliasFlag || exactBrandFlag {
		t.Fatalf("unexpected exact flags: name=%v model=%v alias=%v brand=%v", exactNameFlag, exactModelFlag, exactAliasFlag, exactBrandFlag)
	}
	if !(exactName > exactModel && exactModel > exactAlias && exactAlias > exactBrand && exactBrand > prefixName && prefixName > exactVariant && exactVariant > subName && subName > exactCategory && exactCategory > dictOnlyName && dictOnlyName > 0) {
		t.Fatalf("unexpected weight hierarchy: name=%d model=%d alias=%d brand=%d prefixName=%d variant=%d subName=%d category=%d dictOnly=%d",
			exactName, exactModel, exactAlias, exactBrand, prefixName, exactVariant, subName, exactCategory, dictOnlyName)
	}

	// Cross-field competition: an exact name match must rank ahead of a broad multi-field prefix match even if the broad sum is higher.
	broadExact, broadScore := scoreSearchRow(searchRow{Brand: "Oolong Reserve", Name: "Oolong Reserve"}, nil, direct, nil)
	if broadExact || broadScore <= exactName {
		t.Fatalf("expected broad multi-field prefix to be non-exact with higher raw sum, got exact=%v score=%d (exactName=%d)", broadExact, broadScore, exactName)
	}
	competing := []searchRow{
		{ID: "p-broad", Brand: "Oolong Reserve", Name: "Oolong Reserve", VariantID: "v1", ExactMatch: broadExact, Score: broadScore},
		{ID: "p-exact", Name: "Oolong", VariantID: "v1", ExactMatch: exactNameFlag, Score: exactName},
	}
	sortSearchRows(competing)
	if competing[0].ID != "p-exact" {
		t.Fatalf("exact match must outrank multi-field broad match: %+v", competing)
	}

	// Multiple matching aliases on one product must not stack to beat a single exact alias.
	_, multiAliasSub := scoreSearchRow(searchRow{Name: "Gift Box"}, []string{"taiwan oolong", "alishan oolong", "high oolong"}, direct, nil)
	if multiAliasSub >= exactAlias {
		t.Fatalf("multiple substring aliases (%d) must not outrank exact alias (%d)", multiAliasSub, exactAlias)
	}
}

func TestValidLocale(t *testing.T) {
	for _, tc := range []struct {
		locale string
		want   bool
	}{
		{"en", true},
		{"zh-TW", true},
		{"zh-CN", true},
		{"th", true},
		{"vi", true},
		{"ms", true},
		{"fil", true},
		{"xx", false},
	} {
		if got := validLocale(tc.locale); got != tc.want {
			t.Fatalf("validLocale(%q)=%v, want %v", tc.locale, got, tc.want)
		}
	}
}

func TestS2TWConverter(t *testing.T) {
	svc := newSearchService(nil)
	for _, tc := range []struct {
		input string
		want  string
	}{
		{"凤梨酥", "鳳梨酥"},
		{"时钟", "時鐘"},
		{"闹钟", "鬧鐘"},
		{"钟表", "鐘錶"},
		{"挂钟", "掛鐘"},
		{"座钟", "座鐘"},
		{"壁钟", "壁鐘"},
		{"钟点", "鐘點"},
		{"红烧牛肉泡面", "紅燒牛肉泡麵"},
		{"红烧牛肉面", "紅燒牛肉麵"},
		{"乌龙", "烏龍"},
		{"高山乌龙茶", "高山烏龍茶"},
		{"面膜", "面膜"},
		{"保湿面膜", "保濕面膜"},
		{"爱文芒果干", "愛文芒果乾"},
		{"干贝酱", "干貝醬"},
		{"豆干", "豆干"},
		{"肉松蛋卷", "肉鬆蛋捲"},
		{"洗发水", "洗髮水"},
		{"黑糖姜茶", "黑糖薑茶"},
		{"台湾伴手礼", "台灣伴手禮"},
		{"台中太阳饼", "台中太陽餅"},
		{"阿里山高山茶", "阿里山高山茶"},
		{"维格饼家", "維格餅家"},
		{"糖村牛轧糖", "糖村牛軋糖"},
		{"香葱牛轧饼", "香蔥牛軋餅"},
		{"taiwan 凤梨酥", "taiwan 鳳梨酥"},
		{"pineapple cake", "pineapple cake"},
		{"bánh dứa", "bánh dứa"},
	} {
		got := svc.s2tw.Convert(tc.input)
		if got != tc.want {
			t.Fatalf("Convert(%q)=%q, want %q", tc.input, got, tc.want)
		}
		if tc.input == "面膜" && got == "麵膜" {
			t.Fatalf("Convert(%q) must not convert 面膜 to 麵膜", tc.input)
		}
	}

	for _, trad := range []string{"鳳梨酥", "台灣", "台中", "阿里山", "面膜", "干貝", "紅燒牛肉泡麵", "高山烏龍茶"} {
		if got := svc.s2tw.Convert(trad); got != trad {
			t.Fatalf("idempotency failed for %q: got %q", trad, got)
		}
	}
}

func TestBuildSearchQuerySQL(t *testing.T) {
	db := bun.NewDB(nil, sqlitedialect.New())
	sqlStr := buildSearchQuery(db, "banh dua", "banh dua", nil).String()
	if strings.Contains(sqlStr, "platform_operated") {
		t.Fatalf("search query must not filter platform_operated: %s", sqlStr)
	}
	if !strings.Contains(sqlStr, "o.hidden=0") {
		t.Fatalf("search query must exclude hidden offers: %s", sqlStr)
	}
	if !strings.Contains(sqlStr, "p.category") {
		t.Fatalf("search query must select p.category for Best Match scoring: %s", sqlStr)
	}
	if !strings.Contains(sqlStr, "WHERE ") || !strings.Contains(sqlStr, " GLOB ") {
		t.Fatalf("search query must push candidate filtering into SQL WHERE GLOB: %s", sqlStr)
	}
}

func TestBuildOffersQuerySQL(t *testing.T) {
	db := bun.NewDB(nil, sqlitedialect.New())
	var offers []offerModel
	sqlStr := buildOffersQuery(db, &offers, []string{"v1", "v2"}).String()
	if strings.Contains(sqlStr, "platform_operated") {
		t.Fatalf("offers query must not filter platform_operated: %s", sqlStr)
	}
	if !strings.Contains(sqlStr, "LEFT JOIN platforms AS pl ON pl.id=m.platform_id") {
		t.Fatalf("offers query must LEFT JOIN platforms: %s", sqlStr)
	}
	if !strings.Contains(sqlStr, "o.hidden = 0") {
		t.Fatalf("offers query must exclude hidden offers: %s", sqlStr)
	}
}

func TestSearchSQLiteIntegration(t *testing.T) {
	sqlDB, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer sqlDB.Close()
	sqlDB.SetMaxOpenConns(1)

	if _, err := sqlDB.Exec("PRAGMA foreign_keys = ON"); err != nil {
		t.Fatalf("enable foreign_keys: %v", err)
	}
	for _, rel := range []string{
		filepath.Join("migrations", "0001_product_index.sql"),
		filepath.Join("migrations", "0002_fx_rates.sql"),
		filepath.Join("testdata", "fixture.sql"),
		filepath.Join("migrations", "0003_brand_direct_shops.sql"),
	} {
		rawSQL, err := os.ReadFile(rel)
		if err != nil {
			t.Fatalf("read %s: %v", rel, err)
		}
		tx, err := sqlDB.Begin()
		if err != nil {
			t.Fatalf("begin tx for %s: %v", rel, err)
		}
		if _, err := tx.Exec(string(rawSQL)); err != nil {
			_ = tx.Rollback()
			t.Fatalf("exec %s: %v", rel, err)
		}
		if err := tx.Commit(); err != nil {
			t.Fatalf("commit %s: %v", rel, err)
		}
	}

	fkRows, err := sqlDB.Query("PRAGMA foreign_key_check")
	if err != nil {
		t.Fatalf("foreign_key_check: %v", err)
	}
	defer fkRows.Close()
	if fkRows.Next() {
		t.Fatalf("unexpected foreign key violation after migrations")
	}

	// Add brand direct-shop Merchant (platform_id IS NULL), visible & hidden Offers,
	// and a Product whose only Offer is hidden.
	if _, err := sqlDB.Exec(`
		INSERT INTO merchants (id, name, platform_id, platform_operated)
		VALUES ('m-brand', 'Brand Official Shop', NULL, 0);
		INSERT INTO products (id, brand, name, model, category)
		VALUES ('p-hidden-only', 'Hidden Brand', '鳳梨酥隱藏款', '', 'food');
		INSERT INTO variants (id, product_id, name)
		VALUES ('v-hidden-only', 'p-hidden-only', '6 入');
		INSERT INTO offers (id, variant_id, merchant_id, outbound_link, amount, checked_on, hidden) VALUES
			('o-brand-visible', 'v1', 'm-brand', 'https://brand.example/p1', 420, '2026-12-15', 0),
			('o-brand-hidden', 'v1', 'm-brand', 'https://brand.example/p1-old', 390, '2026-12-10', 1),
			('o-only-hidden', 'v-hidden-only', 'm-brand', 'https://brand.example/hidden', 500, '2026-12-15', 1);
	`); err != nil {
		t.Fatalf("seed brand direct-shop data: %v", err)
	}

	svc := newSearchService(bun.NewDB(sqlDB, sqlitedialect.New()))
	mux := http.NewServeMux()
	handler := api.HandlerWithOptions(svc, api.StdHTTPServerOptions{BaseRouter: mux})

	req := httptest.NewRequest(http.MethodGet, "/api/search?q="+url.QueryEscape("鳳梨酥")+"&locale=zh-TW&market=SG", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}

	var raw struct {
		Results []struct {
			ID      string `json:"id"`
			Variant struct {
				ID string `json:"id"`
			} `json:"variant"`
			Offers []struct {
				ID       string          `json:"id"`
				Merchant json.RawMessage `json:"merchant"`
			} `json:"offers"`
		} `json:"results"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &raw); err != nil {
		t.Fatalf("unmarshal raw: %v", err)
	}

	var variantIDs []string
	var v1Offers []struct {
		ID       string          `json:"id"`
		Merchant json.RawMessage `json:"merchant"`
	}
	for _, r := range raw.Results {
		variantIDs = append(variantIDs, r.Variant.ID)
		if r.ID == "p-hidden-only" {
			t.Fatalf("hidden-only product must be excluded from search results: %s", rec.Body.String())
		}
		if r.Variant.ID == "v1" {
			v1Offers = r.Offers
		}
	}
	if !reflect.DeepEqual(variantIDs, []string{"v1", "v2", "v3"}) {
		t.Fatalf("variantIDs=%v, want [v1 v2 v3]", variantIDs)
	}
	if len(v1Offers) != 3 {
		t.Fatalf("v1 offers count=%d, want 3 (o-brand-visible, o1, o3; o-brand-hidden excluded): %+v", len(v1Offers), v1Offers)
	}
	if v1Offers[0].ID != "o-brand-visible" {
		t.Fatalf("first v1 offer=%s, want o-brand-visible", v1Offers[0].ID)
	}
	if strings.Contains(string(v1Offers[0].Merchant), `"platform"`) {
		t.Fatalf("brand direct-shop merchant must omit platform: %s", v1Offers[0].Merchant)
	}
	if !strings.Contains(string(v1Offers[0].Merchant), `"name":"Brand Official Shop"`) {
		t.Fatalf("unexpected brand direct-shop merchant: %s", v1Offers[0].Merchant)
	}
	if v1Offers[1].ID != "o1" || !strings.Contains(string(v1Offers[1].Merchant), `"platform":{"id":"pf1","name":"Example Mall"}`) {
		t.Fatalf("legacy platform offer o1 mismatch: %+v %s", v1Offers[1].ID, v1Offers[1].Merchant)
	}
	if v1Offers[2].ID != "o3" || !strings.Contains(string(v1Offers[2].Merchant), `"platform":{"id":"pf1","name":"Example Mall"}`) {
		t.Fatalf("visible legacy offer o3 mismatch: %+v %s", v1Offers[2].ID, v1Offers[2].Merchant)
	}
}

func TestSearchProductsAPI(t *testing.T) {
	type fixtureProduct struct {
		id       string
		brand    string
		name     string
		category string
		variant  string
		zhAlias  string
		aliases  []string
	}
	fixture := []fixtureProduct{
		{id: "p1", brand: "Example Bakery", name: "鳳梨酥", category: "food", variant: "10 入", zhAlias: "鳳梨酥", aliases: []string{"pineapple cake", "鳳梨酥"}},
		{id: "p2", brand: "Example Bakery", name: "鳳梨酥禮盒", category: "food", variant: "12 入", zhAlias: "鳳梨酥禮盒", aliases: []string{"pineapple cake box", "鳳梨酥禮盒"}},
		{id: "p3", brand: "Example Noodle", name: "紅燒牛肉泡麵", category: "food", variant: "5 包", zhAlias: "紅燒牛肉泡麵", aliases: []string{"instant braised beef noodles", "紅燒牛肉泡麵"}},
		{id: "p4", brand: "Example Tea", name: "高山烏龍茶", category: "tea", variant: "150 克", zhAlias: "高山烏龍茶", aliases: []string{"high-mountain oolong tea", "高山烏龍茶"}},
		{id: "p5", brand: "Example Beauty", name: "保濕面膜", category: "beauty", variant: "10 片裝", zhAlias: "保濕面膜", aliases: []string{"sheet mask", "保濕面膜"}},
	}

	svc := newSearchService(nil)
	svc.searchFn = func(_ *http.Request, q, normalized string, dictTerms []string) ([]api.Product, map[string]string, error) {
		directTerms := foldUniqueTerms(q, normalized)
		foldedDict := foldUniqueTerms(dictTerms...)

		var rows []searchRow
		byID := make(map[string]fixtureProduct, len(fixture))
		for _, p := range fixture {
			byID[p.id] = p
			row := searchRow{
				ID:          p.id,
				Brand:       p.brand,
				Name:        p.name,
				Category:    p.category,
				VariantID:   p.id + "-v1",
				VariantName: p.variant,
			}
			exact, score := scoreSearchRow(row, p.aliases, directTerms, foldedDict)
			if score == 0 {
				continue
			}
			row.ExactMatch = exact
			row.Score = score
			rows = append(rows, row)
		}

		sortSearchRows(rows)
		results := make([]api.Product, 0, len(rows))
		aliases := make(map[string]string, len(rows))
		for _, row := range rows {
			p := byID[row.ID]
			aliases[row.ID] = p.zhAlias
			results = append(results, api.Product{
				Id:      row.ID,
				Brand:   row.Brand,
				Name:    row.Name,
				Model:   row.Model,
				Variant: api.Variant{Id: row.VariantID, Name: row.VariantName},
				Offers: []api.Offer{{
					Id:           row.ID + "-o1",
					OutboundLink: "https://example.com/" + row.ID,
					Merchant:     api.Merchant{Id: "m1", Name: p.brand},
				}},
			})
		}
		return results, aliases, nil
	}

	mux := http.NewServeMux()
	handler := api.HandlerWithOptions(svc, api.StdHTTPServerOptions{BaseRouter: mux})

	callAPI := func(q, locale string) api.SearchResponse {
		req := httptest.NewRequest(http.MethodGet, "/api/search?q="+url.QueryEscape(q)+"&locale="+url.QueryEscape(locale)+"&market=SG", nil)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET /api/search q=%q status=%d body=%s", q, rec.Code, rec.Body.String())
		}
		var resp api.SearchResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatalf("unmarshal response for q=%q: %v", q, err)
		}
		return resp
	}

	pineapple := callAPI("凤梨酥", "zh-CN")
	if pineapple.Query != "凤梨酥" {
		t.Fatalf("query=%q, want 凤梨酥", pineapple.Query)
	}
	if !reflect.DeepEqual(pineapple.SearchTerms, []string{"鳳梨酥"}) {
		t.Fatalf("searchTerms=%v, want [鳳梨酥]", pineapple.SearchTerms)
	}
	if len(pineapple.Results) < 2 || pineapple.Results[0].Id != "p1" || pineapple.Results[0].Name != "鳳梨酥" {
		t.Fatalf("expected 鳳梨酥 (p1) ranked first, got %+v", pineapple.Results)
	}

	noodles := callAPI("红烧牛肉泡面", "zh-CN")
	if noodles.Query != "红烧牛肉泡面" {
		t.Fatalf("query=%q, want 红烧牛肉泡面", noodles.Query)
	}
	if !reflect.DeepEqual(noodles.SearchTerms, []string{"紅燒牛肉泡麵"}) {
		t.Fatalf("searchTerms=%v, want [紅燒牛肉泡麵]", noodles.SearchTerms)
	}
	if len(noodles.Results) != 1 || noodles.Results[0].Id != "p3" {
		t.Fatalf("expected 紅燒牛肉泡麵 (p3), got %+v", noodles.Results)
	}

	oolong := callAPI("乌龙", "zh-CN")
	if !reflect.DeepEqual(oolong.SearchTerms, []string{"烏龍"}) {
		t.Fatalf("searchTerms=%v, want [烏龍]", oolong.SearchTerms)
	}
	if len(oolong.Results) != 1 || oolong.Results[0].Id != "p4" {
		t.Fatalf("expected 高山烏龍茶 (p4), got %+v", oolong.Results)
	}

	mask := callAPI("面膜", "zh-CN")
	if !reflect.DeepEqual(mask.SearchTerms, []string{"面膜"}) || mask.SearchTerms[0] == "麵膜" {
		t.Fatalf("searchTerms=%v, want [面膜] and never 麵膜", mask.SearchTerms)
	}
	if len(mask.Results) != 1 || mask.Results[0].Id != "p5" {
		t.Fatalf("expected 保濕面膜 (p5), got %+v", mask.Results)
	}

	enPineapple := callAPI("pineapple cake", "en")
	if !reflect.DeepEqual(enPineapple.SearchTerms, []string{"鳳梨酥", "鳳梨酥禮盒"}) {
		t.Fatalf("en searchTerms=%v, want [鳳梨酥 鳳梨酥禮盒]", enPineapple.SearchTerms)
	}
	if len(enPineapple.Results) != 2 || enPineapple.Results[0].Id != "p1" {
		t.Fatalf("expected p1 ranked first for pineapple cake, got %+v", enPineapple.Results)
	}
}

func TestSearchSQLiteBestMatchAndVietnamese(t *testing.T) {
	sqlDB, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer sqlDB.Close()
	sqlDB.SetMaxOpenConns(1)

	if _, err := sqlDB.Exec("PRAGMA foreign_keys = ON"); err != nil {
		t.Fatalf("enable foreign_keys: %v", err)
	}
	for _, rel := range []string{
		filepath.Join("migrations", "0001_product_index.sql"),
		filepath.Join("migrations", "0002_fx_rates.sql"),
		filepath.Join("migrations", "0003_brand_direct_shops.sql"),
		filepath.Join("migrations", "0004_curated_brand_offers.sql"),
	} {
		rawSQL, err := os.ReadFile(rel)
		if err != nil {
			t.Fatalf("read %s: %v", rel, err)
		}
		if _, err := sqlDB.Exec(string(rawSQL)); err != nil {
			t.Fatalf("exec %s: %v", rel, err)
		}
	}

	// Add controlled ranking products to verify weighted Best Match ordering across fields.
	if _, err := sqlDB.Exec(`
		INSERT INTO products (id, brand, name, model, category) VALUES
			('rank-cat',   'Generic Co', 'Gift Assortment', '',      'nougat'),
			('rank-brand', 'Nougat Co',  'Classic Box',     '',      'food'),
			('rank-name',  'Other Co',   'Nougat',          '',      'food');
		INSERT INTO variants (id, product_id, name) VALUES
			('rank-cat-v1',   'rank-cat',   'Standard'),
			('rank-brand-v1', 'rank-brand', 'Standard'),
			('rank-name-v1',  'rank-name',  'Standard');
		INSERT INTO offers (id, variant_id, merchant_id, outbound_link, amount, checked_on, hidden) VALUES
			('rank-cat-o1',   'rank-cat-v1',   'sugar-official', 'https://example.com/cat',   100, '2026-12-16', 0),
			('rank-brand-o1', 'rank-brand-v1', 'sugar-official', 'https://example.com/brand', 100, '2026-12-16', 0),
			('rank-name-o1',  'rank-name-v1',  'sugar-official', 'https://example.com/name',  100, '2026-12-16', 0);
	`); err != nil {
		t.Fatalf("seed ranking fixtures: %v", err)
	}

	svc := newSearchService(bun.NewDB(sqlDB, sqlitedialect.New()))
	mux := http.NewServeMux()
	handler := api.HandlerWithOptions(svc, api.StdHTTPServerOptions{BaseRouter: mux})

	callAPI := func(q, locale string) api.SearchResponse {
		req := httptest.NewRequest(http.MethodGet, "/api/search?q="+url.QueryEscape(q)+"&locale="+url.QueryEscape(locale)+"&market=VN", nil)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET /api/search q=%q status=%d body=%s", q, rec.Code, rec.Body.String())
		}
		var resp api.SearchResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatalf("unmarshal response for q=%q: %v", q, err)
		}
		return resp
	}

	// 1. Vietnamese with diacritics, without diacritics, uppercase, and NFD decomposed must match identical products.
	wantPineapple := []string{
		"vigorkobo-apple-pineapple-cake",
		"vigorkobo-tea-pineapple-cake",
		"vigorkobo-tea-pineapple-cake",
	}
	for _, q := range []string{"bánh dứa", "banh dua", "BÁNH DỨA", "ba\u0301nh du\u031b\u0301a"} {
		resp := callAPI(q, "vi")
		var gotIDs []string
		for _, r := range resp.Results {
			gotIDs = append(gotIDs, r.Id)
		}
		if !reflect.DeepEqual(gotIDs, wantPineapple) {
			t.Fatalf("Vietnamese query %q returned %v, want %v", q, gotIDs, wantPineapple)
		}
	}

	// 2. Vietnamese "keo nougat" without diacritic matches "kẹo nougat" alias.
	keo := callAPI("keo nougat", "vi")
	if len(keo.Results) != 2 || keo.Results[0].Id != "sugar-r710-gift-set" || keo.Results[1].Id != "sugar-u705-gift-set" {
		t.Fatalf("keo nougat results=%+v", keo.Results)
	}

	// 3. Vietnamese "tra" without diacritic triggers dictionary term "trà -> 茶" and matches 鳳梨茶酥禮盒.
	tra := callAPI("tra", "vi")
	if len(tra.Results) == 0 || tra.Results[0].Id != "vigorkobo-tea-pineapple-cake" {
		t.Fatalf("tra results=%+v, want vigorkobo-tea-pineapple-cake", tra.Results)
	}

	// 4. Weighted Best Match ordering for "nougat":
	// exact name (rank-name) > exact alias (sugar-r710/u705) > prefix brand (rank-brand) > exact category (rank-cat).
	nougat := callAPI("nougat", "en")
	var nougatIDs []string
	for _, r := range nougat.Results {
		nougatIDs = append(nougatIDs, r.Id)
	}
	wantNougat := []string{
		"rank-name",
		"sugar-r710-gift-set",
		"sugar-u705-gift-set",
		"rank-brand",
		"rank-cat",
	}
	if !reflect.DeepEqual(nougatIDs, wantNougat) {
		t.Fatalf("nougat Best Match order=%v, want %v", nougatIDs, wantNougat)
	}

	// 5. Exact model match "R710" returns sugar-r710-gift-set first.
	r710 := callAPI("r710", "en")
	if len(r710.Results) != 1 || r710.Results[0].Id != "sugar-r710-gift-set" {
		t.Fatalf("r710 results=%+v", r710.Results)
	}

	// 6. NFD Vietnamese, non-ASCII case-insensitive letters ("İ", "K", "Ñ"/"ñ"), and literal GLOB metacharacters ("*", "?", "[") must match end-to-end.
	if _, err := sqlDB.Exec(`
		INSERT INTO products (id, brand, name, model, category) VALUES
			('nfd-vi-prod', 'NFD Bakery', 'ba` + "\u0301" + `nh mi` + "\u0300" + `', '', 'food'),
			('unicode-special-prod', 'EspaÑa Co', 'İstanbK PiÑa', '', 'food'),
			('glob-meta-prod', 'Meta Co', 'Gift*Box?[1]', '', 'food'),
			('long-repeat-prod', 'Repeat Co', '` + strings.Repeat("a", 500) + `', '', 'food');
		INSERT INTO variants (id, product_id, name) VALUES
			('nfd-vi-v1', 'nfd-vi-prod', 'Single'),
			('unicode-special-v1', 'unicode-special-prod', 'Single'),
			('glob-meta-v1', 'glob-meta-prod', 'Single'),
			('long-repeat-v1', 'long-repeat-prod', 'Single');
		INSERT INTO offers (id, variant_id, merchant_id, outbound_link, amount, checked_on, hidden) VALUES
			('nfd-vi-o1', 'nfd-vi-v1', 'sugar-official', 'https://example.com/nfd', 100, '2026-12-16', 0),
			('unicode-special-o1', 'unicode-special-v1', 'sugar-official', 'https://example.com/special', 100, '2026-12-16', 0),
			('glob-meta-o1', 'glob-meta-v1', 'sugar-official', 'https://example.com/meta', 100, '2026-12-16', 0),
			('long-repeat-o1', 'long-repeat-v1', 'sugar-official', 'https://example.com/repeat', 100, '2026-12-16', 0);
	`); err != nil {
		t.Fatalf("seed NFD, Unicode special, metacharacter, and long-repeat fixtures: %v", err)
	}
	for _, q := range []string{"banh mi", "bánh mì", "ba\u0301nh mi\u0300"} {
		resp := callAPI(q, "vi")
		if len(resp.Results) != 1 || resp.Results[0].Id != "nfd-vi-prod" {
			t.Fatalf("NFD DB query %q returned %+v, want nfd-vi-prod", q, resp.Results)
		}
	}
	for _, q := range []string{"İstanbK", "istanbk", "PiÑa", "piña", "PIÑA"} {
		resp := callAPI(q, "en")
		if len(resp.Results) != 1 || resp.Results[0].Id != "unicode-special-prod" {
			t.Fatalf("special Unicode query %q returned %+v, want unicode-special-prod", q, resp.Results)
		}
	}
	metaResp := callAPI("gift*box?[1]", "en")
	if len(metaResp.Results) != 1 || metaResp.Results[0].Id != "glob-meta-prod" {
		t.Fatalf("GLOB metacharacter query returned %+v, want glob-meta-prod", metaResp.Results)
	}

	// 7. Deterministic D1 GLOB byte-length (< 50-byte D1 limit) & no-unescaped-interior-wildcard checks.
	const d1MaxLikePatternBytes = 50
	if len(nfdCombiningGlob) > 40 || len(nfdCombiningGlob) >= d1MaxLikePatternBytes {
		t.Fatalf("nfdCombiningGlob length=%d must be <= 40 and < D1 limit %d", len(nfdCombiningGlob), d1MaxLikePatternBytes)
	}
	for _, sample := range []string{"pineapple cake", "banh dua", "gift*box?[1]", strings.Repeat("a", 200), strings.Repeat("鳳", 200), strings.Repeat("a", 60) + "z"} {
		pat := globPatternForFoldedTerm(foldSearchText(sample))
		if len(pat) > 40 || len(pat) >= d1MaxLikePatternBytes {
			t.Fatalf("GLOB pattern for %q is %d bytes (must be <= 40 and < D1 limit %d): %s", sample, len(pat), d1MaxLikePatternBytes, pat)
		}
		if !strings.HasPrefix(pat, "*") || !strings.HasSuffix(pat, "*") {
			t.Fatalf("GLOB pattern must start and end with '*': %s", pat)
		}
		interior := strings.ReplaceAll(pat[1:len(pat)-1], "[*]", "")
		if strings.Contains(interior, "*") {
			t.Fatalf("GLOB pattern must not contain unescaped interior '*': %s", pat)
		}
	}
	adv := callAPI(strings.Repeat("a", 60)+"z", "en")
	if len(adv.Results) != 0 {
		t.Fatalf("expected 0 results for adversarial query, got %+v", adv.Results)
	}

	// 8. SQLite-executed GLOB checks for representative NFC/Unicode/metacharacter runes + exhaustive Unicode table invariant.
	for _, r := range []rune{'a', 'á', 'đ', 'İ', 'K', 'ſ', 'Ñ', 'ñ', '鳳', 'พ', '*', '?', '['} {
		pat := globPatternForFoldedTerm(foldSearchText(string(r)))
		var matched int
		if err := sqlDB.QueryRow("SELECT ? GLOB ?", string(r), pat).Scan(&matched); err != nil || matched != 1 {
			t.Fatalf("SQLite GLOB failed for rune %U (%q) with pattern %q: matched=%d err=%v", r, string(r), pat, matched, err)
		}
	}
	for r := rune(0); r <= unicode.MaxRune; r++ {
		if !unicode.IsPrint(r) || r == '*' || r == '?' || r == '[' {
			continue
		}
		folded := foldSearchText(string(r))
		if folded == "" {
			continue
		}
		pat := globPatternForFoldedTerm(folded)
		if pat != "*?*" && !strings.ContainsRune(pat, r) {
			t.Fatalf("globPatternForFoldedTerm(%q) = %q does not cover rune %U (%q)", folded, pat, r, string(r))
		}
	}

	// 9. SQL pre-filter returns only the rare NFD row (0 NFC rows) for a zero-result query, and Go rejects it.
	var zeroCandidates []searchRow
	if err := buildSearchQuery(bun.NewDB(sqlDB, sqlitedialect.New()), "zzzz-no-match", "zzzz-no-match", nil).Scan(t.Context(), &zeroCandidates); err != nil {
		t.Fatalf("zero-result SQL pre-filter failed: %v", err)
	}
	for _, c := range zeroCandidates {
		if c.ID != "nfd-vi-prod" {
			t.Fatalf("unexpected NFC candidate %q returned for non-matching query", c.ID)
		}
	}
}
