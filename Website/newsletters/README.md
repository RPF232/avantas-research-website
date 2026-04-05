# Newsletter Archive

This directory contains all generated weekly market newsletters in PDF format.

## File Naming Convention

Newsletters are named using the following format:
- `YYYY-MM-DD.market-newsletter.pdf`

## Newsletter Contents

Each newsletter includes:

### 📊 Market Performance
- S&P 500 (SPY)
- NASDAQ (QQQ) 
- Dow Jones (DIA)
- Russell 2000 (IWM)
- Gold (GLD)
- 20+ Year Treasury (TLT)
- VIX Volatility (VXX)

### 📰 Market News
- Top financial news from Google News
- Market catalysts and events
- Economic indicators and policy updates

### 🤖 AI-Generated Analysis
- Executive Summary
- Market Performance Analysis
- Key Catalysts
- Sector Highlights
- Looking Ahead
- Market Outlook

## Generation

Newsletters are automatically generated using:
- **Alpha Vantage API** for real-time market data
- **Google News** for market news and analysis
- **OpenAI** for content generation and analysis
- **PDFKit** for professional PDF formatting

## Access

- **API Endpoint**: `/api/newsletter/generate`
- **Download**: `/api/newsletter/download/{filename}`
- **List All**: `/api/newsletter/list`
- **Test Page**: `/newsletter-test.html`

## Automation

To set up automated weekly generation, you can use:
```bash
# Generate newsletter manually
node generate-newsletter.js

# Or via API
curl -X POST http://localhost:3000/api/newsletter/generate
```

## File Management

- Old newsletters are automatically archived
- Files are organized by date
- PDF files are optimized for email distribution
- Each newsletter is approximately 2-4 pages
