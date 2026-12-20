// Command chromedp drives a browserbay slot with chromedp, as a Go service does. test/chromedp.browser.test.ts runs it.
//
// Usage: chromedp <slot CDP URL> <page URL>, with the slot token in BROWSERBAY_TOKEN. It prints the page's title, then the
// title of the popup that the page's link opens.
package main

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"time"

	"github.com/chromedp/cdproto/target"
	"github.com/chromedp/chromedp"
	"github.com/chromedp/chromedp/remote"
)

func main() {
	if len(os.Args) != 3 || os.Getenv("BROWSERBAY_TOKEN") == "" {
		fmt.Fprintln(os.Stderr, "usage: BROWSERBAY_TOKEN=<token> chromedp <slot CDP URL> <page URL>")
		os.Exit(2)
	}
	if err := run(os.Args[1], os.Args[2], os.Getenv("BROWSERBAY_TOKEN")); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(cdpURL, pageURL, token string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	allocCtx, cancelAlloc := remote.NewAllocator(ctx, cdpURL,
		remote.NoModifyURL,
		remote.WithDialHTTPHeader(http.Header{"X-Browserbay-Token": {token}}))
	defer cancelAlloc()
	tab, cancelTab := chromedp.NewContext(allocCtx)
	defer cancelTab()

	if err := chromedp.Do(tab, chromedp.Navigate(pageURL)); err != nil {
		return fmt.Errorf("navigate: %w", err)
	}
	title, err := chromedp.Run(tab, chromedp.Title())
	if err != nil {
		return fmt.Errorf("title: %w", err)
	}
	fmt.Println(title)

	// WaitNewTarget listens for target events on the page's own session.
	popupID := chromedp.WaitNewTarget(tab, func(info *target.Info) bool { return info.URL != "" && info.URL != "about:blank" })
	if err := chromedp.Do(tab, chromedp.Click(chromedp.ID("popup"))); err != nil {
		return fmt.Errorf("click: %w", err)
	}
	var id target.ID
	select {
	case id = <-popupID:
	case <-ctx.Done():
		return fmt.Errorf("popup: %w", ctx.Err())
	}
	popup, cancelPopup := chromedp.NewContext(tab, chromedp.WithTargetID(id))
	defer cancelPopup()
	if err := chromedp.Do(popup, chromedp.WaitReady(chromedp.CSS("body"))); err != nil {
		return fmt.Errorf("popup: %w", err)
	}
	popupTitle, err := chromedp.Run(popup, chromedp.Title())
	if err != nil {
		return fmt.Errorf("popup title: %w", err)
	}
	fmt.Println(popupTitle)
	return nil
}
