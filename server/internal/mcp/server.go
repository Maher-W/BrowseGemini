package mcp

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"

	"github.com/Maher-W/BrowseGemini/server/internal/hub"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type ServerWrapper struct {
	mcpServer *mcp.Server
	hub       *hub.Hub
}

func NewServer(h *hub.Hub) *ServerWrapper {
	s := mcp.NewServer(&mcp.Implementation{
		Name:    "browse-gemini",
		Version: "1.0.0",
	}, nil)

	sw := &ServerWrapper{
		mcpServer: s,
		hub:       h,
	}

	sw.registerTools()
	return sw
}

func (sw *ServerWrapper) Handler() http.Handler {
	return mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server {
		return sw.mcpServer
	}, &mcp.StreamableHTTPOptions{})
}

func (sw *ServerWrapper) ensureConnected() error {
	if !sw.hub.IsConnected() {
		return fmt.Errorf("Chrome extension is currently toggled OFF. Ask the user to enable it in their browser.")
	}
	return nil
}

// -------------------------------------------------------------
// Input Structs with jsonschema tags for Gemini
// -------------------------------------------------------------

type BrowserTabsInput struct {
	Action string  `json:"action" jsonschema:"Action to perform: 'list' (list all tabs), 'new' (open new tab), 'switch' (focus tab), 'close' (close tab)"`
	TabID  *int    `json:"tabId,omitempty" jsonschema:"Target tab ID (required for 'switch' and 'close')"`
	URL    *string `json:"url,omitempty" jsonschema:"URL to navigate to when opening a 'new' tab (defaults to 'about:blank')"`
}

type BrowserScreenshotInput struct {
	TabID    *int  `json:"tabId,omitempty" jsonschema:"Target tab ID to capture (defaults to the currently active tab)"`
	Quality  *int  `json:"quality,omitempty" jsonschema:"JPEG quality 20-100 (default 75)"`
	FullPage *bool `json:"fullPage,omitempty" jsonschema:"Capture the full scrollable page instead of only the visible viewport"`
}

type BrowserGetElementsInput struct {
	TabID *int `json:"tabId,omitempty" jsonschema:"Target tab ID to inspect (defaults to the currently active tab)"`
}

type BrowserReadPageInput struct {
	Mode     *string `json:"mode,omitempty" jsonschema:"What to extract: 'both' (default), 'accessibility' (compact semantic tree), or 'text' (clean readable text)"`
	MaxChars *int    `json:"maxChars,omitempty" jsonschema:"Maximum characters to return per section (500-30000, default 12000)"`
	TabID    *int    `json:"tabId,omitempty" jsonschema:"Target tab ID (defaults to active tab)"`
}

type BrowserFindInput struct {
	Query string `json:"query" jsonschema:"Text, aria-label, placeholder, title, or value to search for (case-insensitive)"`
	Limit *int   `json:"limit,omitempty" jsonschema:"Maximum number of matching elements to return (default 20, max 50)"`
	TabID *int   `json:"tabId,omitempty" jsonschema:"Target tab ID (defaults to active tab)"`
}

type BrowserClickInput struct {
	X          *int    `json:"x,omitempty" jsonschema:"Viewport X coordinate to click (optional if selector is provided)"`
	Y          *int    `json:"y,omitempty" jsonschema:"Viewport Y coordinate to click (optional if selector is provided)"`
	Selector   *string `json:"selector,omitempty" jsonschema:"CSS selector to scroll into view and click (used if x/y are omitted)"`
	Button     *string `json:"button,omitempty" jsonschema:"Mouse button: 'left' (default), 'right', or 'middle'"`
	ClickCount *int    `json:"clickCount,omitempty" jsonschema:"Click count: 1 for single click (default), 2 for double click"`
	TabID      *int    `json:"tabId,omitempty" jsonschema:"Target tab ID (defaults to active tab)"`
}

type BrowserMoveMouseInput struct {
	X     int  `json:"x" jsonschema:"Viewport X coordinate to move cursor to"`
	Y     int  `json:"y" jsonschema:"Viewport Y coordinate to move cursor to"`
	TabID *int `json:"tabId,omitempty" jsonschema:"Target tab ID (defaults to active tab)"`
}

type BrowserDragInput struct {
	StartX int  `json:"startX" jsonschema:"Starting X coordinate"`
	StartY int  `json:"startY" jsonschema:"Starting Y coordinate"`
	EndX   int  `json:"endX" jsonschema:"Ending X coordinate"`
	EndY   int  `json:"endY" jsonschema:"Ending Y coordinate"`
	TabID  *int `json:"tabId,omitempty" jsonschema:"Target tab ID (defaults to active tab)"`
}

type BrowserScrollInput struct {
	X      *int `json:"x,omitempty" jsonschema:"Viewport X coordinate to center scroll on (default 640)"`
	Y      *int `json:"y,omitempty" jsonschema:"Viewport Y coordinate to center scroll on (default 360)"`
	DeltaX *int `json:"deltaX,omitempty" jsonschema:"Horizontal scroll pixels (positive = right, negative = left)"`
	DeltaY *int `json:"deltaY,omitempty" jsonschema:"Vertical scroll pixels (positive = down, negative = up)"`
	TabID  *int `json:"tabId,omitempty" jsonschema:"Target tab ID (defaults to active tab)"`
}

type BrowserTypeInput struct {
	Text       string `json:"text" jsonschema:"Text string to insert into the currently focused input element"`
	PressEnter *bool  `json:"pressEnter,omitempty" jsonschema:"Whether to automatically press the Enter key after typing"`
	TabID      *int   `json:"tabId,omitempty" jsonschema:"Target tab ID (defaults to active tab)"`
}

type BrowserFillInput struct {
	Selector   *string `json:"selector,omitempty" jsonschema:"CSS selector of the input/textarea to focus and fill (optional if x/y are provided)"`
	X          *int    `json:"x,omitempty" jsonschema:"Viewport X coordinate of the input (optional if selector is provided)"`
	Y          *int    `json:"y,omitempty" jsonschema:"Viewport Y coordinate of the input (optional if selector is provided)"`
	Text       string  `json:"text" jsonschema:"Text to fill into the input"`
	Clear      *bool   `json:"clear,omitempty" jsonschema:"Whether to clear existing text before typing (default true)"`
	PressEnter *bool   `json:"pressEnter,omitempty" jsonschema:"Whether to press Enter after filling (default false)"`
	TabID      *int    `json:"tabId,omitempty" jsonschema:"Target tab ID (defaults to active tab)"`
}

type BrowserSelectInput struct {
	Selector string  `json:"selector" jsonschema:"CSS selector of the <select> element"`
	Value    *string `json:"value,omitempty" jsonschema:"Option value attribute to select"`
	Label    *string `json:"label,omitempty" jsonschema:"Visible option label text to select (case-insensitive)"`
	Index    *int    `json:"index,omitempty" jsonschema:"Zero-based option index to select"`
	TabID    *int    `json:"tabId,omitempty" jsonschema:"Target tab ID (defaults to active tab)"`
}

type BrowserShortcutInput struct {
	Shortcut string `json:"shortcut" jsonschema:"Shortcut key combo to press (e.g. 'Ctrl+C', 'Ctrl+V', 'Ctrl+X', 'Ctrl+A', 'Ctrl+Z', 'Ctrl+T', 'Ctrl+W', 'Ctrl+Shift+T', 'Ctrl+Tab', 'Ctrl+R', 'Alt+Left', 'Alt+Right', 'Enter', 'Escape', 'Tab', 'Backspace', 'ArrowDown', 'ArrowUp')"`
	TabID    *int   `json:"tabId,omitempty" jsonschema:"Target tab ID (defaults to active tab)"`
}

type BrowserNavigateInput struct {
	URL         string `json:"url" jsonschema:"Target URL to load, or navigation keywords 'back', 'forward', 'reload'"`
	WaitForLoad *bool  `json:"waitForLoad,omitempty" jsonschema:"Wait for page load completion before returning (default true)"`
	TabID       *int   `json:"tabId,omitempty" jsonschema:"Target tab ID (defaults to active tab)"`
}

type BrowserWaitInput struct {
	Selector  *string `json:"selector,omitempty" jsonschema:"CSS selector to wait for until visible"`
	Text      *string `json:"text,omitempty" jsonschema:"Text substring to wait for on the page"`
	TimeoutMs *int    `json:"timeoutMs,omitempty" jsonschema:"Maximum wait time in ms (default 10000, max 20000)"`
	Ms        *int    `json:"ms,omitempty" jsonschema:"Fixed delay in ms when no selector/text is given (max 15000)"`
	TabID     *int    `json:"tabId,omitempty" jsonschema:"Target tab ID (defaults to active tab)"`
}

type BrowserEvalInput struct {
	Expression string `json:"expression" jsonschema:"JavaScript expression or async function body to evaluate in the page context"`
	TabID      *int   `json:"tabId,omitempty" jsonschema:"Target tab ID (defaults to active tab)"`
}

type BrowserConsoleLogsInput struct {
	Level *string `json:"level,omitempty" jsonschema:"Filter by log level (e.g. 'log', 'warn', 'error')"`
	Clear *bool   `json:"clear,omitempty" jsonschema:"Clear buffered logs after reading"`
	Limit *int    `json:"limit,omitempty" jsonschema:"Maximum number of recent logs to return (default 50, max 150)"`
	TabID *int    `json:"tabId,omitempty" jsonschema:"Target tab ID (defaults to active tab)"`
}

type BrowserNetworkLogsInput struct {
	URLFilter *string `json:"urlFilter,omitempty" jsonschema:"Case-insensitive URL substring filter"`
	Clear     *bool   `json:"clear,omitempty" jsonschema:"Clear buffered network requests after reading"`
	Limit     *int    `json:"limit,omitempty" jsonschema:"Maximum number of recent requests to return (default 50, max 150)"`
	TabID     *int    `json:"tabId,omitempty" jsonschema:"Target tab ID (defaults to active tab)"`
}

type BrowserCookiesInput struct {
	Action *string `json:"action,omitempty" jsonschema:"Action: 'get' (default) or 'delete'"`
	Name   *string `json:"name,omitempty" jsonschema:"Cookie name (required for 'delete')"`
	URL    *string `json:"url,omitempty" jsonschema:"Target URL (defaults to current tab URL)"`
	TabID  *int    `json:"tabId,omitempty" jsonschema:"Target tab ID (defaults to active tab)"`
}

// -------------------------------------------------------------
// Tool Registration
// -------------------------------------------------------------

func (sw *ServerWrapper) forwardTool(ctx context.Context, action string, in any) (*mcp.CallToolResult, any, error) {
	if err := sw.ensureConnected(); err != nil {
		return errorResult(err), nil, nil
	}
	resp, err := sw.hub.SendCommand(ctx, action, in)
	if err != nil {
		return errorResult(err), nil, nil
	}
	return textResult(string(resp.Data)), nil, nil
}

func (sw *ServerWrapper) registerTools() {
	// 1. browser_tabs
	mcp.AddTool(sw.mcpServer, &mcp.Tool{
		Name:        "browser_tabs",
		Description: "Manage browser tabs: list all open tabs with their IDs, open a new tab, switch active tab focus, or close a tab.",
	}, func(ctx context.Context, req *mcp.CallToolRequest, in BrowserTabsInput) (*mcp.CallToolResult, any, error) {
		return sw.forwardTool(ctx, "browser_tabs", in)
	})

	// 2. browser_screenshot
	mcp.AddTool(sw.mcpServer, &mcp.Tool{
		Name:        "browser_screenshot",
		Description: "Captures a screenshot of the active (or specified) browser tab via CDP Page.captureScreenshot (JPEG max width 1280px by default, or fullPage), returning both the visual image and viewport metadata.",
	}, func(ctx context.Context, req *mcp.CallToolRequest, in BrowserScreenshotInput) (*mcp.CallToolResult, any, error) {
		if err := sw.ensureConnected(); err != nil {
			return errorResult(err), nil, nil
		}
		resp, err := sw.hub.SendCommand(ctx, "browser_screenshot", in)
		if err != nil {
			return errorResult(err), nil, nil
		}

		var payload struct {
			TabID  int    `json:"tabId"`
			URL    string `json:"url"`
			Title  string `json:"title"`
			Width  int    `json:"width"`
			Height int    `json:"height"`
			Image  string `json:"image"`
		}
		if err := json.Unmarshal(resp.Data, &payload); err != nil {
			return errorResult(err), nil, nil
		}

		desc := fmt.Sprintf("Tab #%d (%dx%d px)\nTitle: %s\nURL: %s",
			payload.TabID, payload.Width, payload.Height, payload.Title, payload.URL)

		return &mcp.CallToolResult{
			Content: []mcp.Content{
				&mcp.ImageContent{
					Data:     []byte(payload.Image),
					MIMEType: "image/jpeg",
				},
				&mcp.TextContent{
					Text: desc,
				},
			},
		}, nil, nil
	})

	// 3. browser_get_elements
	mcp.AddTool(sw.mcpServer, &mcp.Tool{
		Name:        "browser_get_elements",
		Description: "Inspects the page and returns all visible interactive elements (links, buttons, inputs, dropdowns) with their center (x, y) coordinates, text/aria-labels, tag, and index.",
	}, func(ctx context.Context, req *mcp.CallToolRequest, in BrowserGetElementsInput) (*mcp.CallToolResult, any, error) {
		return sw.forwardTool(ctx, "browser_get_elements", in)
	})

	// 4. browser_read_page
	mcp.AddTool(sw.mcpServer, &mcp.Tool{
		Name:        "browser_read_page",
		Description: "Extracts the page's semantic Accessibility Tree and/or clean readable text without taking a screenshot. Much faster and more token-efficient for reading content.",
	}, func(ctx context.Context, req *mcp.CallToolRequest, in BrowserReadPageInput) (*mcp.CallToolResult, any, error) {
		return sw.forwardTool(ctx, "browser_read_page", in)
	})

	// 5. browser_find
	mcp.AddTool(sw.mcpServer, &mcp.Tool{
		Name:        "browser_find",
		Description: "Semantically searches the page for elements matching a text, aria-label, placeholder, title, or value query, returning center (x, y) coordinates and CSS selectors.",
	}, func(ctx context.Context, req *mcp.CallToolRequest, in BrowserFindInput) (*mcp.CallToolResult, any, error) {
		return sw.forwardTool(ctx, "browser_find", in)
	})

	// 6. browser_click
	mcp.AddTool(sw.mcpServer, &mcp.Tool{
		Name:        "browser_click",
		Description: "Dispatches trusted CDP mouse events (moved, pressed, released) at viewport (x, y) or by CSS selector. Supports left/right/middle button and single/double clicks.",
	}, func(ctx context.Context, req *mcp.CallToolRequest, in BrowserClickInput) (*mcp.CallToolResult, any, error) {
		return sw.forwardTool(ctx, "browser_click", in)
	})

	// 7. browser_move_mouse
	mcp.AddTool(sw.mcpServer, &mcp.Tool{
		Name:        "browser_move_mouse",
		Description: "Moves the mouse cursor to the specified viewport (x, y) coordinate via CDP Input.dispatchMouseEvent.",
	}, func(ctx context.Context, req *mcp.CallToolRequest, in BrowserMoveMouseInput) (*mcp.CallToolResult, any, error) {
		return sw.forwardTool(ctx, "browser_move_mouse", in)
	})

	// 8. browser_drag
	mcp.AddTool(sw.mcpServer, &mcp.Tool{
		Name:        "browser_drag",
		Description: "Drags from (startX, startY) to (endX, endY) with intermediate mouse movements to simulate a natural drag-and-drop gesture.",
	}, func(ctx context.Context, req *mcp.CallToolRequest, in BrowserDragInput) (*mcp.CallToolResult, any, error) {
		return sw.forwardTool(ctx, "browser_drag", in)
	})

	// 9. browser_scroll
	mcp.AddTool(sw.mcpServer, &mcp.Tool{
		Name:        "browser_scroll",
		Description: "Scrolls the page or container at (x, y) by deltaX and deltaY pixels using trusted CDP mouseWheel events.",
	}, func(ctx context.Context, req *mcp.CallToolRequest, in BrowserScrollInput) (*mcp.CallToolResult, any, error) {
		return sw.forwardTool(ctx, "browser_scroll", in)
	})

	// 10. browser_type
	mcp.AddTool(sw.mcpServer, &mcp.Tool{
		Name:        "browser_type",
		Description: "Types text directly into the focused web element via CDP Input.insertText, with optional Enter key press.",
	}, func(ctx context.Context, req *mcp.CallToolRequest, in BrowserTypeInput) (*mcp.CallToolResult, any, error) {
		return sw.forwardTool(ctx, "browser_type", in)
	})

	// 11. browser_fill
	mcp.AddTool(sw.mcpServer, &mcp.Tool{
		Name:        "browser_fill",
		Description: "Focuses an input by CSS selector or (x, y), optionally clears existing text, types the new text, and optionally presses Enter.",
	}, func(ctx context.Context, req *mcp.CallToolRequest, in BrowserFillInput) (*mcp.CallToolResult, any, error) {
		return sw.forwardTool(ctx, "browser_fill", in)
	})

	// 12. browser_select
	mcp.AddTool(sw.mcpServer, &mcp.Tool{
		Name:        "browser_select",
		Description: "Selects an option in a <select> dropdown by CSS selector using option value, label text, or index.",
	}, func(ctx context.Context, req *mcp.CallToolRequest, in BrowserSelectInput) (*mcp.CallToolResult, any, error) {
		return sw.forwardTool(ctx, "browser_select", in)
	})

	// 13. browser_shortcut
	mcp.AddTool(sw.mcpServer, &mcp.Tool{
		Name:        "browser_shortcut",
		Description: "Executes keyboard shortcuts and keys. Browser-level shortcuts (Ctrl+T, Ctrl+W, Ctrl+Shift+T, Ctrl+Tab, Ctrl+R, Alt+Left, Alt+Right) are intercepted and executed natively via Chrome APIs; page-level shortcuts (Ctrl+C, Ctrl+V, Ctrl+A, Escape, Enter, Arrow keys) are dispatched via CDP Input.dispatchKeyEvent.",
	}, func(ctx context.Context, req *mcp.CallToolRequest, in BrowserShortcutInput) (*mcp.CallToolResult, any, error) {
		return sw.forwardTool(ctx, "browser_shortcut", in)
	})

	// 14. browser_navigate
	mcp.AddTool(sw.mcpServer, &mcp.Tool{
		Name:        "browser_navigate",
		Description: "Navigates the tab to a specific URL, or executes navigation actions ('back', 'forward', 'reload'), waiting for page load by default.",
	}, func(ctx context.Context, req *mcp.CallToolRequest, in BrowserNavigateInput) (*mcp.CallToolResult, any, error) {
		return sw.forwardTool(ctx, "browser_navigate", in)
	})

	// 15. browser_wait
	mcp.AddTool(sw.mcpServer, &mcp.Tool{
		Name:        "browser_wait",
		Description: "Waits until a CSS selector becomes visible, specific text appears on the page, or a fixed ms delay elapses.",
	}, func(ctx context.Context, req *mcp.CallToolRequest, in BrowserWaitInput) (*mcp.CallToolResult, any, error) {
		return sw.forwardTool(ctx, "browser_wait", in)
	})

	// 16. browser_eval
	mcp.AddTool(sw.mcpServer, &mcp.Tool{
		Name:        "browser_eval",
		Description: "Evaluates JavaScript in the page context (supports async/await) and returns the JSON result. Ideal for extracting structured data in one call.",
	}, func(ctx context.Context, req *mcp.CallToolRequest, in BrowserEvalInput) (*mcp.CallToolResult, any, error) {
		return sw.forwardTool(ctx, "browser_eval", in)
	})

	// 17. browser_console_logs
	mcp.AddTool(sw.mcpServer, &mcp.Tool{
		Name:        "browser_console_logs",
		Description: "Returns recent browser console messages and uncaught exceptions for the tab, with optional level filter and clear flag.",
	}, func(ctx context.Context, req *mcp.CallToolRequest, in BrowserConsoleLogsInput) (*mcp.CallToolResult, any, error) {
		return sw.forwardTool(ctx, "browser_console_logs", in)
	})

	// 18. browser_network_logs
	mcp.AddTool(sw.mcpServer, &mcp.Tool{
		Name:        "browser_network_logs",
		Description: "Enables network monitoring for the tab and returns recent HTTP/XHR/Fetch requests and responses with status codes and errors.",
	}, func(ctx context.Context, req *mcp.CallToolRequest, in BrowserNetworkLogsInput) (*mcp.CallToolResult, any, error) {
		return sw.forwardTool(ctx, "browser_network_logs", in)
	})

	// 19. browser_cookies
	mcp.AddTool(sw.mcpServer, &mcp.Tool{
		Name:        "browser_cookies",
		Description: "Reads or deletes cookies for the current tab's URL (or a specified URL) via CDP.",
	}, func(ctx context.Context, req *mcp.CallToolRequest, in BrowserCookiesInput) (*mcp.CallToolResult, any, error) {
		return sw.forwardTool(ctx, "browser_cookies", in)
	})
}

func errorResult(err error) *mcp.CallToolResult {
	return &mcp.CallToolResult{
		IsError: true,
		Content: []mcp.Content{
			&mcp.TextContent{
				Text: err.Error(),
			},
		},
	}
}

func textResult(content string) *mcp.CallToolResult {
	return &mcp.CallToolResult{
		Content: []mcp.Content{
			&mcp.TextContent{
				Text: content,
			},
		},
	}
}
