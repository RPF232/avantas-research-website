const axios = require('axios');
const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');
const OpenAI = require('openai');
const { xai } = require('@ai-sdk/xai');
const GoogleNewsService = require('./google-news');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

// pdf-parse - it exports a PDFParse class
let PDFParse;
try {
    const pdfParseModule = require('pdf-parse');
    PDFParse = pdfParseModule.PDFParse || pdfParseModule;
} catch (e) {
    PDFParse = null;
    console.warn('pdf-parse not available:', e.message);
}

class NewsletterGenerator {
    constructor() {
        // Ensure .env is loaded (in case it wasn't loaded before module was required)
        if (!process.env.OPENAI_API_KEY) {
            const fs = require('fs');
            const envPath = path.join(__dirname, '..', '.env');
            const altEnvPath = path.resolve(process.cwd(), '.env');
            
            // Try multiple paths
            if (fs.existsSync(envPath)) {
                require('dotenv').config({ path: envPath });
            } else if (fs.existsSync(altEnvPath)) {
                require('dotenv').config({ path: altEnvPath });
            } else {
                // Try default location
                require('dotenv').config();
            }
        }
        
        this.alphaVantageKey = process.env.ALPHA_VANTAGE_API_KEY;
        this.openaiKey = process.env.OPENAI_API_KEY;
        this.grokKey = process.env.GROK_API_KEY;
        this.newsApiKey = process.env.NEWS_API_KEY;
        this.finnhubKey = process.env.FINNHUB_API_KEY;
        this.fredApiKey = process.env.FRED_API_KEY;
        
        // Initialize OpenAI client only if API key is available
        if (this.openaiKey) {
        this.openai = new OpenAI({ apiKey: this.openaiKey });
        } else {
            console.warn('⚠️  OPENAI_API_KEY not found. AI-generated content will use fallback templates.');
            this.openai = null;
        }
        
        // Initialize Grok client only if API key is available
        if (this.grokKey) {
        this.grok = xai({ apiKey: this.grokKey });
        } else {
            this.grok = null;
        }
        this.googleNews = new GoogleNewsService();
        
        // Rate limiting for Alpha Vantage Premium (75 calls/minute)
        this.apiCalls = [];
        this.maxCallsPerMinute = 70; // Leave some buffer
        this.callInterval = 1000; // 1 second between calls
        
        // Asset symbols - EXACT same as Research page (direct_research_updater.py)
        this.assets = {
            'S&P 500': 'SPY',
            'Nasdaq 100': 'QQQ',
            'Gold (USD/oz)': 'GLD',
            'US 10Y Treasury Yield': 'TLT',
            'iShares IG Corp Bond (LQD)': 'LQD',
            'Bitcoin (BTC-USD)': 'BTCUSD',
            'Nikkei 225 (Japan)': 'EWJ',
            'Hang Seng Index (Hong Kong)': 'EWH',
            'STOXX Europe 50': 'FEZ',
            'CSI 300 (China)': 'ASHR'
        };
        
        // Initialize cache
        this.cache = new Map();
        this.cacheExpiry = 30 * 60 * 1000; // 30 minutes cache expiry
        this.cacheFile = './newsletters/cache.json';
        
        // Load cache from file if it exists
        this.loadCacheFromFile();
    }

    getCachedData(key) {
        const cached = this.cache.get(key);
        if (cached && (Date.now() - cached.timestamp) < this.cacheExpiry) {
            return cached.data;
        }
        return null;
    }

    setCachedData(key, data) {
        this.cache.set(key, {
            data: data,
            timestamp: Date.now()
        });
        // Save to file after each cache update
        this.saveCacheToFile();
    }

    clearCache() {
        this.cache.clear();
        console.log('🗑️ Cache cleared');
    }

    getCacheStatus() {
        const cacheSize = this.cache.size;
        const cacheKeys = Array.from(this.cache.keys());
        return {
            size: cacheSize,
            keys: cacheKeys,
            expiry: this.cacheExpiry / (60 * 1000) // Convert to minutes
        };
    }

    loadCacheFromFile() {
        try {
            const fs = require('fs');
            if (fs.existsSync(this.cacheFile)) {
                const cacheData = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
                this.cache = new Map(cacheData);
                console.log(`📂 Loaded ${this.cache.size} items from cache file`);
            }
        } catch (error) {
            console.log('📂 No cache file found, starting fresh');
        }
    }

    saveCacheToFile() {
        try {
            const fs = require('fs');
            const cacheData = Array.from(this.cache.entries());
            fs.writeFileSync(this.cacheFile, JSON.stringify(cacheData, null, 2));
            console.log(`💾 Saved ${this.cache.size} items to cache file`);
        } catch (error) {
            console.error('Error saving cache to file:', error.message);
        }
    }

    loadHistoricalCache(symbol) {
        try {
            const fs = require('fs');
            const historicalCachePath = path.join(__dirname, '..', 'research-refresh', 'cache', `${symbol}_historical.json`);
            
            if (fs.existsSync(historicalCachePath)) {
                const historicalData = JSON.parse(fs.readFileSync(historicalCachePath, 'utf8'));
                
                if (historicalData && historicalData.data) {
                    // Convert the historical cache format to match our expected format
                    const dates = Object.keys(historicalData.data).sort().reverse();
                    const timeSeries = {};
                    
                    // Convert format: historical cache uses "Close" while Alpha Vantage uses "4. close"
                    dates.forEach(date => {
                        const dayData = historicalData.data[date];
                        timeSeries[date] = {
                            '1. open': dayData.Open.toString(),
                            '2. high': dayData.High.toString(),
                            '3. low': dayData.Low.toString(),
                            '4. close': dayData.Close.toString(),
                            '5. volume': dayData.Volume.toString()
                        };
                    });
                    
                    const latest = historicalData.data[dates[0]];
                    const currentPrice = parseFloat(latest.Close);
                    const volume = parseInt(latest.Volume) || 0;
                    
                    // Calculate data quality
                    const dataQuality = this.calculateDataQuality(dates, timeSeries);
                    
                    return {
                        timeSeries,
                        dates,
                        currentPrice,
                        volume,
                        dataQuality
                    };
                }
            }
        } catch (error) {
            console.log(`  → Could not load historical cache for ${symbol}: ${error.message}`);
        }
        return null;
    }

    async updateHistoricalCacheWithLatestPrices() {
        try {
            console.log('🔄 Updating historical cache files with latest prices...\n');
            const fs = require('fs');
            const cacheDir = path.join(__dirname, '..', 'research-refresh', 'cache');
            
            if (!fs.existsSync(cacheDir)) {
                console.error('❌ Cache directory not found:', cacheDir);
                return false;
            }

            const assetEntries = Object.entries(this.assets);
            let updatedCount = 0;
            let skippedCount = 0;

            for (let i = 0; i < assetEntries.length; i++) {
                const [assetName, symbol] = assetEntries[i];
                console.log(`[${i + 1}/${assetEntries.length}] Updating ${assetName} (${symbol})...`);

                try {
                    // Load existing cache
                    const cacheFilePath = path.join(cacheDir, `${symbol}_historical.json`);
                    let historicalData = null;
                    let lastDate = null;

                    if (fs.existsSync(cacheFilePath)) {
                        historicalData = JSON.parse(fs.readFileSync(cacheFilePath, 'utf8'));
                        if (historicalData && historicalData.data) {
                            const dates = Object.keys(historicalData.data).sort().reverse();
                            lastDate = dates[0]; // Most recent date in cache
                            console.log(`  📂 Existing cache: ${dates.length} data points, last date: ${lastDate}`);
                        }
                    }

                    // Fetch latest data from Alpha Vantage (compact = last 100 days)
                    const dailyData = await this.fetchTimeSeries(symbol, 'TIME_SERIES_DAILY', 'compact');
                    
                    if (!dailyData || !dailyData.timeSeries) {
                        console.log(`  ⚠️  Could not fetch new data for ${symbol}, skipping...`);
                        skippedCount++;
                        continue;
                    }

                    // Get the latest date from API data
                    const apiDates = Object.keys(dailyData.timeSeries).sort().reverse();
                    const latestApiDate = apiDates[0];
                    
                    // Check if we already have this date (compare as strings YYYY-MM-DD)
                    if (lastDate && latestApiDate <= lastDate) {
                        console.log(`  ✓ Cache is up to date (cache: ${lastDate}, API: ${latestApiDate})`);
                        skippedCount++;
                        continue;
                    }
                    
                    console.log(`  📥 New data available: API latest ${latestApiDate}, cache latest ${lastDate || 'none'}`);

                    // Merge new data with existing cache
                    if (historicalData && historicalData.data) {
                        // Add new dates that aren't in cache
                        let newDatesAdded = 0;
                        apiDates.forEach(date => {
                            if (!historicalData.data[date]) {
                                const apiData = dailyData.timeSeries[date];
                                historicalData.data[date] = {
                                    Open: parseFloat(apiData['1. open']),
                                    High: parseFloat(apiData['2. high']),
                                    Low: parseFloat(apiData['3. low']),
                                    Close: parseFloat(apiData['4. close']),
                                    Volume: parseFloat(apiData['5. volume'])
                                };
                                newDatesAdded++;
                            }
                        });

                        if (newDatesAdded > 0) {
                            // Update metadata
                            const allDates = Object.keys(historicalData.data).sort();
                            historicalData.data_points = allDates.length;
                            historicalData.end_date = allDates[allDates.length - 1] + 'T00:00:00';
                            historicalData.last_updated = new Date().toISOString();

                            // Save updated cache
                            fs.writeFileSync(cacheFilePath, JSON.stringify(historicalData, null, 2));
                            console.log(`  ✅ Updated: Added ${newDatesAdded} new data points, total: ${historicalData.data_points}`);
                            updatedCount++;
                        } else {
                            console.log(`  ✓ No new data to add`);
                            skippedCount++;
                        }
                    } else {
                        // Create new cache file if it doesn't exist
                        const allDates = Object.keys(dailyData.timeSeries).sort();
                        const newCacheData = {
                            symbol: symbol,
                            asset_name: assetName,
                            last_updated: new Date().toISOString(),
                            data_points: allDates.length,
                            start_date: allDates[0] + 'T00:00:00',
                            end_date: allDates[allDates.length - 1] + 'T00:00:00',
                            data: {}
                        };

                        allDates.forEach(date => {
                            const apiData = dailyData.timeSeries[date];
                            newCacheData.data[date] = {
                                Open: parseFloat(apiData['1. open']),
                                High: parseFloat(apiData['2. high']),
                                Low: parseFloat(apiData['3. low']),
                                Close: parseFloat(apiData['4. close']),
                                Volume: parseFloat(apiData['5. volume'])
                            };
                        });

                        fs.writeFileSync(cacheFilePath, JSON.stringify(newCacheData, null, 2));
                        console.log(`  ✅ Created new cache: ${allDates.length} data points`);
                        updatedCount++;
                    }

                    // Progress update
                    const progress = ((i + 1) / assetEntries.length * 100).toFixed(1);
                    console.log(`  Progress: ${progress}% (${i + 1}/${assetEntries.length} complete)\n`);

                } catch (error) {
                    console.error(`  ❌ Error updating ${symbol}:`, error.message);
                    skippedCount++;
                }
            }

            console.log(`\n✅ Cache update complete!`);
            console.log(`   Updated: ${updatedCount} files`);
            console.log(`   Skipped: ${skippedCount} files (already up to date or errors)`);
            
            return updatedCount > 0;

        } catch (error) {
            console.error('❌ Error updating historical cache:', error);
            return false;
        }
    }

    async fetchMarketData(assetName, symbol) {
        try {
            // Check cache first
            const cacheKey = `${symbol}_market_data`;
            const cachedData = this.getCachedData(cacheKey);
            if (cachedData) {
                const override = this.getResearchPagePerfOverride(symbol);
                if (override) {
                    cachedData.oneMonthPerf = override.oneMonth;
                    cachedData.sixMonthPerf = override.sixMonth;
                    cachedData.oneYearPerf = override.oneYear;
                    if (Number.isFinite(override.oneYearPercentile)) cachedData.oneYearPercentile = override.oneYearPercentile;
                    if (Number.isFinite(override.fiveYearPercentile)) cachedData.fiveYearPercentile = override.fiveYearPercentile;
                }
                if (cachedData.fiveYearPercentile === undefined) cachedData.fiveYearPercentile = 50;
                if (!Number.isFinite(cachedData.distanceFrom52WeekHighPct)) {
                    const historical = this.loadHistoricalCache(symbol);
                    if (historical && historical.timeSeries && historical.dates) {
                        cachedData.distanceFrom52WeekHighPct = this.computeDistanceFrom52WeekHighPct(
                            historical.timeSeries,
                            historical.dates,
                            historical.currentPrice
                        );
                    }
                }
                console.log(`📋 Using cached data for ${assetName} (${symbol})`);
                return cachedData;
            }

            console.log(`\n📊 Fetching historical data for ${assetName} (${symbol})...`);
            
            // First, try to load from research-refresh historical cache (has full 5-year history!)
            let dailyData = this.loadHistoricalCache(symbol);
            if (dailyData) {
                const daysCovered = Math.floor((new Date(dailyData.dates[0]) - new Date(dailyData.dates[dailyData.dates.length-1])) / (1000*60*60*24));
                console.log(`  ✓ Using historical cache with ${dailyData.dates.length} data points (${daysCovered} days of history)`);
            } else {
                // Try full output first (premium feature), fallback to compact if not available
                dailyData = await this.fetchTimeSeries(symbol, 'TIME_SERIES_DAILY', 'full');
                
                // If full output failed (premium feature), try compact
                if (!dailyData) {
                    console.log(`  → Full output not available, trying compact (100 data points)...`);
                    dailyData = await this.fetchTimeSeries(symbol, 'TIME_SERIES_DAILY', 'compact');
                }

            if (!dailyData) {
                console.error(`❌ No daily data for ${symbol}`);
                    // Try to use expired cache as fallback
                    const expiredCache = this.cache.get(cacheKey);
                    if (expiredCache && expiredCache.data) {
                        console.log(`📋 Using expired cached data as fallback for ${assetName} (${symbol})`);
                        return expiredCache.data;
                    }
                return null;
                }
            }

            const currentPrice = dailyData.currentPrice;
            const dates = dailyData.dates;
            const timeSeries = dailyData.timeSeries;

            // Calculate performance metrics using CALENDAR DAYS (same as Research page)
            const currentDate = new Date(dates[0]);
            
            // 1 Week performance: 7 calendar days ago
            const oneWeekAgo = new Date(currentDate);
            oneWeekAgo.setDate(oneWeekAgo.getDate() - 7);
            const oneWeekDate = this.getClosestDate(dates, oneWeekAgo);
            const oneWeekPerf = oneWeekDate ? ((currentPrice - parseFloat(timeSeries[oneWeekDate]['4. close'])) / parseFloat(timeSeries[oneWeekDate]['4. close'])) * 100 : 0;
            
            // 1 Month performance: 30 calendar days ago
            const oneMonthAgo = new Date(currentDate);
            oneMonthAgo.setDate(oneMonthAgo.getDate() - 30);
            const oneMonthDate = this.getClosestDate(dates, oneMonthAgo);
            let oneMonthPerf = oneMonthDate ? ((currentPrice - parseFloat(timeSeries[oneMonthDate]['4. close'])) / parseFloat(timeSeries[oneMonthDate]['4. close'])) * 100 : 0;
            
            // Calculate how many days of data we have
            const oldestDate = dates[dates.length - 1];
            const oldestPrice = parseFloat(timeSeries[oldestDate]['4. close']);
            const daysAvailable = Math.floor((currentDate - new Date(oldestDate)) / (1000 * 60 * 60 * 24));
            
            // 6 Months performance: 180 calendar days ago
            // Note: With compact output (~100 days), we may not have 6M data
            const sixMonthsAgo = new Date(currentDate);
            sixMonthsAgo.setDate(sixMonthsAgo.getDate() - 180);
            const sixMonthDate = this.getClosestDate(dates, sixMonthsAgo);
            // Only calculate if we have data for that period, otherwise use oldest available
            let sixMonthPerf;
            if (sixMonthDate && dates.indexOf(sixMonthDate) >= 0) {
                sixMonthPerf = ((currentPrice - parseFloat(timeSeries[sixMonthDate]['4. close'])) / parseFloat(timeSeries[sixMonthDate]['4. close'])) * 100;
            } else if (daysAvailable >= 90) {
                // Use oldest available data if we have at least 90 days
                sixMonthPerf = ((currentPrice - oldestPrice) / oldestPrice) * 100;
            } else {
                sixMonthPerf = 0; // Not enough data
            }
            
            // 1 Year performance: 365 calendar days ago
            // Note: With compact output (~100 days), we won't have 1Y data
            const oneYearAgo = new Date(currentDate);
            oneYearAgo.setDate(oneYearAgo.getDate() - 365);
            const oneYearDate = this.getClosestDate(dates, oneYearAgo);
            // Only calculate if we have data for that period, otherwise use oldest available
            let oneYearPerf;
            if (oneYearDate && dates.indexOf(oneYearDate) >= 0) {
                oneYearPerf = ((currentPrice - parseFloat(timeSeries[oneYearDate]['4. close'])) / parseFloat(timeSeries[oneYearDate]['4. close'])) * 100;
            } else if (daysAvailable >= 180) {
                // Use oldest available data if we have at least 180 days
                oneYearPerf = ((currentPrice - oldestPrice) / oldestPrice) * 100;
            } else {
                oneYearPerf = 0; // Not enough data
            }

            // Override 1M/6M/1Y performance to match Research page table
            const override = this.getResearchPagePerfOverride(symbol);
            if (override) {
                oneMonthPerf = override.oneMonth;
                sixMonthPerf = override.sixMonth;
                oneYearPerf = override.oneYear;
            }

            // Calculate percentiles using EXACT same logic as Research page
            let oneYearPercentile = this.calculatePercentileResearchStyle(timeSeries, dates, currentPrice, 365);
            let fiveYearPercentile = this.calculatePercentileResearchStyle(timeSeries, dates, currentPrice, 365 * 5);

            if (override) {
                if (Number.isFinite(override.oneYearPercentile)) oneYearPercentile = override.oneYearPercentile;
                if (Number.isFinite(override.fiveYearPercentile)) fiveYearPercentile = override.fiveYearPercentile;
            }

            const distanceFrom52WeekHighPct = this.computeDistanceFrom52WeekHighPct(timeSeries, dates, currentPrice);

            console.log(`✅ ${assetName}: 1W ${oneWeekPerf.toFixed(1)}%, 1M ${oneMonthPerf.toFixed(1)}%, 6M ${sixMonthPerf.toFixed(1)}%, 1Y ${oneYearPerf.toFixed(1)}%`);

            const result = {
                symbol,
                name: assetName,
                currentPrice,
                oneWeekPerf,
                oneMonthPerf,
                sixMonthPerf,
                oneYearPerf,
                oneYearPercentile,
                fiveYearPercentile,
                distanceFrom52WeekHighPct,
                volume: dailyData.volume,
                date: dates[0],
                dataQuality: dailyData.dataQuality,
                dataDaysAvailable: daysAvailable // Track how many days of data we have
            };

            // Cache the result
            this.setCachedData(cacheKey, result);
            console.log(`💾 Cached data for ${assetName} (${symbol})`);

            return result;
        } catch (error) {
            console.error(`❌ Error fetching data for ${symbol}:`, error.message);
            return null;
        }
    }

    getClosestDate(dates, targetDate) {
        const targetTime = targetDate.getTime();
        let closestDate = null;
        let minDiff = Infinity;
        
        for (const date of dates) {
            const dateTime = new Date(date).getTime();
            const diff = Math.abs(dateTime - targetTime);
            if (diff < minDiff && dateTime <= targetTime) {
                minDiff = diff;
                closestDate = date;
            }
        }
        
        return closestDate;
    }

    /**
     * % distance of last close from the highest daily high over the last ~252 trading sessions (52-week window).
     * Negative when below that high (typical); near 0% at the rolling high.
     */
    computeDistanceFrom52WeekHighPct(timeSeries, dates, currentPrice) {
        if (!timeSeries || !dates || !dates.length || !Number.isFinite(currentPrice)) return null;
        const n = Math.min(252, dates.length);
        let maxHigh = 0;
        for (let i = 0; i < n; i++) {
            const d = dates[i];
            const row = timeSeries[d];
            if (!row) continue;
            const hi = parseFloat(row['2. high']);
            const cl = parseFloat(row['4. close']);
            const high = Number.isFinite(hi) ? hi : cl;
            if (Number.isFinite(high) && high > maxHigh) maxHigh = high;
        }
        if (!(maxHigh > 0)) return null;
        return ((currentPrice / maxHigh - 1) * 100);
    }

    calculatePercentileResearchStyle(timeSeries, dates, currentPrice, periodDays) {
        const currentDate = new Date(dates[0]);
        const periodStart = new Date(currentDate);
        periodStart.setDate(periodStart.getDate() - periodDays);
        
        const periodPrices = [];
        for (const date of dates) {
            const dateObj = new Date(date);
            if (dateObj >= periodStart && dateObj <= currentDate && timeSeries[date]) {
                periodPrices.push(parseFloat(timeSeries[date]['4. close']));
            }
        }
        
        if (periodPrices.length < 10) {
            return 50; // Default if insufficient data
        }
        
        // Calculate percentile: percentage of prices that are less than current price
        const pricesBelowCurrent = periodPrices.filter(price => price < currentPrice).length;
        const percentile = (pricesBelowCurrent / periodPrices.length) * 100;
        
        return Math.round(percentile);
    }

    /**
     * Single source of truth for 1M/6M/1Y returns and percentiles — must match `research.html` performance table.
     * (US 10Y / TLT is tracked elsewhere on the site; not shown in that table.)
     */
    getResearchPagePerfOverride(symbol) {
        const researchPagePerfOverrides = {
            BTCUSD: { oneMonth: 2.8, sixMonth: -35.2, oneYear: -24.4, oneYearPercentile: 85, fiveYearPercentile: 92 },
            LQD: { oneMonth: -2.4, sixMonth: -0.5, oneYear: 2.1, oneYearPercentile: 78, fiveYearPercentile: 65 },
            EWH: { oneMonth: -3.5, sixMonth: 5.1, oneYear: 9.2, oneYearPercentile: 96, fiveYearPercentile: 90 },
            ASHR: { oneMonth: -5.4, sixMonth: -1.8, oneYear: 11.6, oneYearPercentile: 96, fiveYearPercentile: 78 },
            QQQ: { oneMonth: -6.1, sixMonth: 10.8, oneYear: 22.7, oneYearPercentile: 88, fiveYearPercentile: 97 },
            SPY: { oneMonth: -5.0, sixMonth: 12.4, oneYear: 16.1, oneYearPercentile: 92, fiveYearPercentile: 98 },
            EWJ: { oneMonth: -5.6, sixMonth: 21.4, oneYear: 52.9, oneYearPercentile: 94, fiveYearPercentile: 99 },
            FEZ: { oneMonth: -6.8, sixMonth: 4.3, oneYear: 7.3, oneYearPercentile: 82, fiveYearPercentile: 88 },
            GLD: { oneMonth: -12.2, sixMonth: 31.5, oneYear: 50.2, oneYearPercentile: 99, fiveYearPercentile: 100 }
        };

        return researchPagePerfOverrides[symbol] || null;
    }

    async waitForRateLimit() {
        const now = Date.now();
        const oneMinuteAgo = now - 60000;
        
        // Remove calls older than 1 minute
        this.apiCalls = this.apiCalls.filter(callTime => callTime > oneMinuteAgo);
        
        // If we're at the limit, wait
        if (this.apiCalls.length >= this.maxCallsPerMinute) {
            const oldestCall = Math.min(...this.apiCalls);
            const waitTime = 60000 - (now - oldestCall) + 1000; // Wait until oldest call is 1 minute old + buffer
            console.log(`Rate limit reached. Waiting ${Math.ceil(waitTime/1000)} seconds...`);
            await new Promise(resolve => setTimeout(resolve, waitTime));
        }
        
        // Add current call
        this.apiCalls.push(now);
        
        // Wait between calls to be respectful
        await new Promise(resolve => setTimeout(resolve, this.callInterval));
    }

    async fetchTimeSeries(symbol, functionName, outputsize) {
        try {
            await this.waitForRateLimit();
            
            const url = `https://www.alphavantage.co/query?function=${functionName}&symbol=${symbol}&apikey=${this.alphaVantageKey}&outputsize=${outputsize}`;
            console.log(`Fetching ${functionName} for ${symbol}...`);
            
            const response = await axios.get(url);
            
            // Log full response for debugging if there's an issue
            if (response.data['Error Message']) {
                console.error(`❌ Error fetching ${functionName} for ${symbol}:`, response.data['Error Message']);
                return null;
            }

            if (response.data['Note']) {
                console.warn(`⚠️ API call limit warning for ${symbol}:`, response.data['Note']);
                // If rate limited, try with compact outputsize as fallback
                if (outputsize === 'full' && response.data['Note'].toLowerCase().includes('call frequency')) {
                    console.log(`  → Retrying with compact outputsize for ${symbol}...`);
                    const compactUrl = url.replace('outputsize=full', 'outputsize=compact');
                    const compactResponse = await axios.get(compactUrl);
                    if (compactResponse.data['Time Series (Daily)']) {
                        console.log(`  ✓ Got compact data for ${symbol}`);
                        // Continue with compact data
                        const timeSeriesKey = 'Time Series (Daily)';
                        const timeSeries = compactResponse.data[timeSeriesKey];
                        if (timeSeries) {
                            const dates = Object.keys(timeSeries).sort().reverse();
                            const latest = timeSeries[dates[0]];
                            const currentPrice = parseFloat(latest['4. close']);
                            const volume = parseInt(latest['5. volume']) || 0;
                            const dataQuality = this.calculateDataQuality(dates, timeSeries);
                            console.log(`✓ ${functionName} data for ${symbol}: ${dates.length} data points (compact), quality: ${dataQuality.toFixed(1)}%`);
                            return {
                                timeSeries,
                                dates,
                                currentPrice,
                                volume,
                                dataQuality
                            };
                        }
                    }
                }
                return null;
            }

            if (response.data['Information']) {
                console.warn(`ℹ️ API Information for ${symbol}:`, response.data['Information']);
                // Check if it's about API key or subscription
                if (response.data['Information'].toLowerCase().includes('api key') || 
                    response.data['Information'].toLowerCase().includes('premium')) {
                    console.error(`  → This may require a premium API key or the free tier doesn't support full outputsize`);
                }
                return null;
            }

            const timeSeriesKey = functionName === 'TIME_SERIES_DAILY' ? 'Time Series (Daily)' :
                                 functionName === 'TIME_SERIES_WEEKLY' ? 'Weekly Time Series' :
                                 'Monthly Time Series';

            const timeSeries = response.data[timeSeriesKey];
            if (!timeSeries) {
                console.error(`❌ No ${functionName} data for ${symbol}`);
                console.error(`  → Response keys:`, Object.keys(response.data));
                // Try compact as fallback
                if (outputsize === 'full') {
                    console.log(`  → Attempting fallback with compact outputsize...`);
                    const compactUrl = url.replace('outputsize=full', 'outputsize=compact');
                    try {
                        const compactResponse = await axios.get(compactUrl);
                        if (compactResponse.data[timeSeriesKey]) {
                            const compactTimeSeries = compactResponse.data[timeSeriesKey];
                            const dates = Object.keys(compactTimeSeries).sort().reverse();
                            const latest = compactTimeSeries[dates[0]];
                            const currentPrice = parseFloat(latest['4. close']);
                            const volume = parseInt(latest['5. volume']) || 0;
                            const dataQuality = this.calculateDataQuality(dates, compactTimeSeries);
                            console.log(`✓ Using compact data for ${symbol}: ${dates.length} data points, quality: ${dataQuality.toFixed(1)}%`);
                            return {
                                timeSeries: compactTimeSeries,
                                dates,
                                currentPrice,
                                volume,
                                dataQuality
                            };
                        }
                    } catch (fallbackError) {
                        console.error(`  → Fallback also failed:`, fallbackError.message);
                    }
                }
                return null;
            }

            const dates = Object.keys(timeSeries).sort().reverse();
            const latest = timeSeries[dates[0]];
            const currentPrice = parseFloat(latest['4. close']);
            const volume = parseInt(latest['5. volume']) || 0;

            // Calculate data quality score
            const dataQuality = this.calculateDataQuality(dates, timeSeries);

            console.log(`✓ ${functionName} data for ${symbol}: ${dates.length} data points, quality: ${dataQuality.toFixed(1)}%`);

            return {
                timeSeries,
                dates,
                currentPrice,
                volume,
                dataQuality
            };
        } catch (error) {
            console.error(`Error fetching ${functionName} for ${symbol}:`, error.message);
            return null;
        }
    }

    calculateDataQuality(dates, timeSeries) {
        const totalDays = dates.length;
        const missingDays = dates.filter(date => !timeSeries[date] || !timeSeries[date]['4. close']).length;
        const completeness = ((totalDays - missingDays) / totalDays) * 100;
        
        // Check for data gaps
        const gaps = this.detectDataGaps(dates);
        const gapPenalty = Math.min(gaps * 5, 20); // Max 20% penalty for gaps
        
        return Math.max(completeness - gapPenalty, 0);
    }

    detectDataGaps(dates) {
        let gaps = 0;
        for (let i = 1; i < dates.length; i++) {
            const current = new Date(dates[i-1]);
            const previous = new Date(dates[i]);
            const daysDiff = (current - previous) / (1000 * 60 * 60 * 24);
            
            // If gap is more than 3 days (weekend + holiday), count as gap
            if (daysDiff > 3) {
                gaps++;
            }
        }
        return gaps;
    }

    calculatePercentileFromData(currentPerformance, data, periodDays) {
        if (!data || !data.timeSeries) {
            return this.calculatePercentile(currentPerformance); // Fallback to simplified
        }

        const dates = data.dates;
        const timeSeries = data.timeSeries;
        const performances = [];

        // Calculate rolling performance for the specified period
        for (let i = periodDays; i < dates.length; i++) {
            const currentDate = dates[i - periodDays];
            const historicalDate = dates[i];
            
            if (timeSeries[currentDate] && timeSeries[historicalDate]) {
                const currentPrice = parseFloat(timeSeries[currentDate]['4. close']);
                const historicalPrice = parseFloat(timeSeries[historicalDate]['4. close']);
                const performance = ((currentPrice - historicalPrice) / historicalPrice) * 100;
                performances.push(performance);
            }
        }

        if (performances.length === 0) {
            return this.calculatePercentile(currentPerformance); // Fallback
        }

        // Sort performances and find percentile
        performances.sort((a, b) => a - b);
        const rank = performances.filter(p => p <= currentPerformance).length;
        const percentile = (rank / performances.length) * 100;
        
        return Math.round(percentile);
    }

    getDateNDaysAgo(dates, days) {
        const targetDate = new Date();
        targetDate.setDate(targetDate.getDate() - days);
        const targetDateStr = targetDate.toISOString().split('T')[0];
        
        // Find the closest available date
        for (const date of dates) {
            if (date <= targetDateStr) {
                return date;
            }
        }
        return dates[dates.length - 1]; // Fallback to oldest available
    }

    calculatePercentile(performance) {
        // Simplified percentile calculation
        // In a real implementation, you'd compare against historical performance data
        if (performance > 20) return 100;
        if (performance > 15) return 99;
        if (performance > 10) return 95;
        if (performance > 5) return 85;
        if (performance > 0) return 70;
        if (performance > -5) return 50;
        if (performance > -10) return 30;
        if (performance > -15) return 15;
        if (performance > -20) return 5;
        return 1;
    }

    async fetchMarketNews() {
        const allNews = [];
        
        // Fetch from multiple sources
        try {
            console.log('📰 Fetching market news from multiple sources...');
            
            // 1. NewsAPI
            if (this.newsApiKey) {
                try {
                    console.log('  → Fetching from NewsAPI...');
                    const newsApiNews = await this.fetchNewsAPI();
                    allNews.push(...newsApiNews);
                    console.log(`  ✓ NewsAPI: ${newsApiNews.length} articles`);
                } catch (error) {
                    console.log(`  ✗ NewsAPI error: ${error.message}`);
                }
            }
            
            // 2. Finnhub
            if (this.finnhubKey) {
                try {
                    console.log('  → Fetching from Finnhub...');
                    const finnhubNews = await this.fetchFinnhubNews();
                    allNews.push(...finnhubNews);
                    console.log(`  ✓ Finnhub: ${finnhubNews.length} articles`);
                } catch (error) {
                    console.log(`  ✗ Finnhub error: ${error.message}`);
                }
            }
            
            // 3. Google News (fallback)
            try {
                console.log('  → Fetching from Google News...');
                const googleNews = await this.googleNews.searchFinancialNews();
                allNews.push(...googleNews.map(article => ({
                title: article.title,
                    description: article.description || '',
                url: article.url,
                publishedAt: article.publishedAt,
                    source: article.source || 'Google News'
                })));
                console.log(`  ✓ Google News: ${googleNews.length} articles`);
            } catch (error) {
                console.log(`  ✗ Google News error: ${error.message}`);
            }
            
            // Remove duplicates and sort by relevance
            const uniqueNews = this.deduplicateNews(allNews);
            return uniqueNews.slice(0, 15); // Return top 15 articles
            
        } catch (error) {
            console.error('Error fetching news:', error.message);
            // Fallback news if all APIs fail
            return [
                {
                    title: "Market Analysis: Weekly Performance Review",
                    description: "This week's market performance shows mixed signals across major indices...",
                    url: "#",
                    publishedAt: new Date().toLocaleDateString(),
                    source: "Market Analysis"
                }
            ];
        }
    }
    
    async fetchNewsAPI() {
        try {
            const today = new Date();
            const weekAgo = new Date(today);
            weekAgo.setDate(weekAgo.getDate() - 7);
            
            const queries = [
                'stock market',
                'Federal Reserve',
                'inflation',
                'earnings',
                'cryptocurrency'
            ];
            
            const allArticles = [];
            
            for (const query of queries) {
                try {
                    const response = await axios.get('https://newsapi.org/v2/everything', {
                        params: {
                            q: query,
                            apiKey: this.newsApiKey,
                            language: 'en',
                            sortBy: 'publishedAt',
                            from: weekAgo.toISOString().split('T')[0],
                            to: today.toISOString().split('T')[0],
                            pageSize: 5
                        }
                    });
                    
                    if (response.data && response.data.articles) {
                        allArticles.push(...response.data.articles.map(article => ({
                            title: article.title,
                            description: article.description || '',
                            url: article.url,
                            publishedAt: article.publishedAt ? new Date(article.publishedAt).toLocaleDateString() : new Date().toLocaleDateString(),
                            source: article.source?.name || 'NewsAPI'
                        })));
                    }
                } catch (error) {
                    console.log(`  NewsAPI query "${query}" failed: ${error.message}`);
                }
            }
            
            return allArticles;
        } catch (error) {
            throw new Error(`NewsAPI fetch failed: ${error.message}`);
        }
    }
    
    async fetchFinnhubNews() {
        try {
            const categories = ['general', 'forex', 'crypto', 'merger'];
            const allArticles = [];
            
            for (const category of categories) {
                try {
                    const response = await axios.get('https://finnhub.io/api/v1/news', {
                        params: {
                            category: category,
                            token: this.finnhubKey
                        }
                    });
                    
                    if (response.data && Array.isArray(response.data)) {
                        allArticles.push(...response.data.slice(0, 5).map(article => ({
                            title: article.headline,
                            description: article.summary || '',
                            url: article.url || '#',
                            publishedAt: article.datetime ? new Date(article.datetime * 1000).toLocaleDateString() : new Date().toLocaleDateString(),
                            source: article.source || 'Finnhub'
                        })));
                    }
                } catch (error) {
                    console.log(`  Finnhub category "${category}" failed: ${error.message}`);
                }
            }
            
            return allArticles;
        } catch (error) {
            throw new Error(`Finnhub fetch failed: ${error.message}`);
        }
    }
    
    deduplicateNews(news) {
        const seen = new Set();
        return news.filter(article => {
            const key = article.title.toLowerCase().trim();
            if (seen.has(key)) {
                return false;
            }
            seen.add(key);
            return true;
        }).sort((a, b) => {
            // Sort by date (newest first)
            return new Date(b.publishedAt) - new Date(a.publishedAt);
        });
    }

    async generateNewsletterContent(marketData, news) {
        try {
            const prompt = `
            Create a professional weekly market newsletter with the following data:

            MARKET PERFORMANCE:
            ${marketData.map((data) => {
                const px = Number.isFinite(data.price) ? data.price : 0;
                const ch = Number.isFinite(data.changePercent) ? data.changePercent : 0;
                return `${data.symbol}: $${px.toFixed(2)} (${ch > 0 ? '+' : ''}${ch.toFixed(1)}%)`;
            }).join('\n')}

            TOP NEWS:
            ${news.map(article => `- ${article.title}`).join('\n')}

            Please create a newsletter with:
            1. Executive Summary (2-3 sentences)
            2. Market Performance Analysis (detailed analysis of the week's performance)
            3. Key Catalysts (what drove the market this week)
            4. Sector Highlights (brief analysis of different sectors)
            5. Looking Ahead (what to watch next week)
            6. Market Outlook (bullish/bearish/neutral with reasoning)

            Make it professional, informative, and suitable for investors. Use a confident but measured tone.
            `;

            const response = await this.openai.completions.create({
                model: "gpt-3.5-turbo-instruct",
                prompt: prompt,
                max_tokens: 1500,
                temperature: 0.7
            });

            return response.choices[0].text.trim();
        } catch (error) {
            console.error('Error generating content with OpenAI:', error.message);
            // Fallback content
            return this.generateFallbackContent(marketData, news);
        }
    }

    generateFallbackContent(marketData, news) {
        const validData = marketData.filter(data => data && data.oneMonthPerf !== undefined);
        const totalChange = validData.reduce((sum, data) => sum + (data.oneMonthPerf || 0), 0);
        const avgChange = validData.length > 0 ? totalChange / validData.length : 0;
        const formatPerf = (value, decimals = 1) => {
            if (value === null || value === undefined || !Number.isFinite(value)) {
                return 'n/a';
            }
            return `${value > 0 ? '+' : ''}${value.toFixed(decimals)}%`;
        };
        const formatMove = (value, decimals = 1) => {
            if (value === null || value === undefined || !Number.isFinite(value)) {
                return 'had no comparable data';
            }
            return `${value > 0 ? 'gained' : 'lost'} ${Math.abs(value).toFixed(decimals)}%`;
        };
        
        return `
EXECUTIVE SUMMARY
This week's market performance showed ${avgChange > 0 ? 'positive' : 'negative'} momentum across major asset classes, with an average 1-month change of ${avgChange.toFixed(1)}%. Key drivers included economic data releases and corporate earnings reports.

MARKET PERFORMANCE ANALYSIS
${validData.map(data => 
    `${data.name}: 1W ${formatMove(data.oneWeekPerf)}, 1M ${formatMove(data.oneMonthPerf)}, 6M ${formatPerf(data.sixMonthPerf)}, 1Y ${formatPerf(data.oneYearPerf)}.`
).join('\n')}

KEY CATALYSTS
- Economic indicators and Federal Reserve policy updates
- Corporate earnings season impact
- Geopolitical developments affecting market sentiment
- Sector rotation and institutional flows

SECTOR HIGHLIGHTS
Technology and growth stocks showed mixed performance, while defensive sectors remained relatively stable. Energy and materials sectors were influenced by commodity price movements.

LOOKING AHEAD
Next week, investors should focus on upcoming economic data releases, earnings reports, and any policy announcements that could impact market direction.

MARKET OUTLOOK
The current market environment suggests a ${avgChange > 1 ? 'cautiously optimistic' : avgChange < -1 ? 'cautious' : 'neutral'} stance, with continued volatility expected as markets digest economic data and corporate performance.
        `;
    }

    // Helper function to convert hex color to RGB
    hexToRgb(hex) {
        const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
        return result ? {
            r: parseInt(result[1], 16),
            g: parseInt(result[2], 16),
            b: parseInt(result[3], 16)
        } : null;
    }

    /**
     * Daily DCOILBRENTEU observations from FRED web API (requires FRED_API_KEY).
     * @see https://fred.stlouisfed.org/docs/api/fred/series_observations.html
     */
    async fetchFredBrentDailyFromApi(apiKey) {
        const start = new Date();
        start.setUTCMonth(start.getUTCMonth() - 18);
        const observationStart = start.toISOString().slice(0, 10);
        const url = new URL('https://api.stlouisfed.org/fred/series/observations');
        url.searchParams.set('series_id', 'DCOILBRENTEU');
        url.searchParams.set('api_key', apiKey);
        url.searchParams.set('file_type', 'json');
        url.searchParams.set('observation_start', observationStart);
        url.searchParams.set('sort_order', 'asc');
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 20000);
        const res = await fetch(url.toString(), { signal: controller.signal });
        clearTimeout(timer);
        if (!res.ok) throw new Error(`FRED API HTTP ${res.status}`);
        const data = await res.json();
        if (data.error_code != null) {
            throw new Error(data.message || `FRED API error ${data.error_code}`);
        }
        const observations = data.observations || [];
        const daily = [];
        for (const o of observations) {
            const v = o.value;
            if (v === '.' || v === '' || v == null) continue;
            const n = parseFloat(String(v));
            if (!Number.isFinite(n)) continue;
            daily.push({ date: o.date, value: n });
        }
        return daily;
    }

    /** Public CSV graph export (no key). Same underlying series as the API. */
    async fetchFredBrentDailyFromCsv() {
        const url = 'https://fred.stlouisfed.org/graph/fredgraph.csv?id=DCOILBRENTEU';
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15000);
        const res = await fetch(url, { signal: controller.signal });
        clearTimeout(timer);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const text = await res.text();
        const lines = text.trim().split(/\r?\n/).slice(1);
        const daily = [];
        for (const line of lines) {
            const comma = line.indexOf(',');
            if (comma === -1) continue;
            const dateStr = line.slice(0, comma);
            const valStr = line.slice(comma + 1).trim();
            if (valStr === '.' || valStr === '') continue;
            const n = parseFloat(valStr);
            if (!Number.isFinite(n)) continue;
            daily.push({ date: dateStr, value: n });
        }
        return daily;
    }

    /**
     * ICE Brent spot (USD/bbl) from FRED DCOILBRENTEU: EIA daily series via St. Louis Fed.
     * Prefers official API when FRED_API_KEY is set; otherwise CSV export.
     * Aggregates to calendar-month averages; returns trailing 12 complete months.
     * @see https://fred.stlouisfed.org/series/DCOILBRENTEU
     */
    aggregateFredDailyToMonthlyTrailing12(dailyPoints) {
        const monthShort = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        const byMonth = new Map();
        for (const { date, value } of dailyPoints) {
            if (!Number.isFinite(value) || !date || date.length < 7) continue;
            const ym = date.slice(0, 7);
            if (!byMonth.has(ym)) byMonth.set(ym, { sum: 0, n: 0 });
            const o = byMonth.get(ym);
            o.sum += value;
            o.n += 1;
        }
        const months = [...byMonth.keys()].sort();
        const last12 = months.slice(-12);
        if (last12.length < 3) throw new Error('Insufficient FRED data');
        const round1 = (x) => Math.round(x * 10) / 10;
        const values = last12.map((ym) => {
            const o = byMonth.get(ym);
            return round1(o.sum / o.n);
        });
        const labels = last12.map((ym) => {
            const [y, m] = ym.split('-');
            return `${monthShort[parseInt(m, 10) - 1]} '${String(y).slice(2)}`;
        });
        const vmin = Math.min(...values);
        const vmax = Math.max(...values);
        const span = vmax - vmin || 1;
        const pad = Math.max(span * 0.1, 4);
        const mean = round1(values.reduce((a, b) => a + b, 0) / values.length);
        const lastObservationDate =
            dailyPoints.length > 0 ? dailyPoints[dailyPoints.length - 1].date : null;
        return {
            values,
            labels,
            yMin: vmin - pad,
            yMax: vmax + pad,
            trailingMean: mean,
            lastObservationDate
        };
    }

    /** ETF proxy rows: min/max last close dates for honest “as of” labelling. */
    static computeMarketDataAsOfLabel(rows) {
        const dates = (rows || []).map((r) => r && r.date).filter(Boolean).sort();
        if (dates.length === 0) return null;
        const fmt = (s) => {
            const d = new Date(`${s}T12:00:00`);
            if (Number.isNaN(d.getTime())) return s;
            return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
        };
        const minD = dates[0];
        const maxD = dates[dates.length - 1];
        if (minD === maxD) return `ETF proxy closes (this table): ${fmt(maxD)}.`;
        return `ETF proxy closes in this batch: ${fmt(minD)} to ${fmt(maxD)} (proxies may refresh on different sessions).`;
    }

    /** Optional JSON: api/data/newsletter-lead-catalyst.json — date keys + "default". */
    loadWeeklyLeadCatalyst(reportDateKey) {
        const configPath = path.join(__dirname, 'data', 'newsletter-lead-catalyst.json');
        try {
            if (!this._weeklyLeadCatalystJson) {
                const raw = fs.readFileSync(configPath, 'utf8');
                this._weeklyLeadCatalystJson = JSON.parse(raw);
            }
            const j = this._weeklyLeadCatalystJson;
            const key = reportDateKey || new Date().toISOString().slice(0, 10);
            const entry = j[key] || j.default;
            if (!entry || !entry.title) return null;
            return {
                title: String(entry.title),
                description: String(entry.description || ''),
                marketImpact: String(entry.marketImpact || ''),
                links: Array.isArray(entry.links) ? entry.links : []
            };
        } catch (e) {
            return null;
        }
    }

    /** Always inject editor lead as #1 when configured; keeps list length at four catalysts. */
    applyWeeklyLeadCatalystFirst(catalysts, reportDateKey) {
        const list = Array.isArray(catalysts) ? [...catalysts] : [];
        const lead = this.loadWeeklyLeadCatalyst(reportDateKey);
        if (!lead) return list.slice(0, 4);
        const leadTitle = (lead.title || '').trim().toLowerCase();
        const rest = list.filter((c) => (c.title || '').trim().toLowerCase() !== leadTitle);
        return [lead, ...rest].slice(0, 4);
    }

    fredApiKeyLooksConfigured() {
        const k = this.fredApiKey || process.env.FRED_API_KEY;
        return (
            typeof k === 'string' &&
            k.length >= 32 &&
            !/placeholder|your_fred/i.test(k)
        );
    }

    async fetchFredBrentMonthlyTrailing12() {
        const tryApi = async () => {
            if (!this.fredApiKeyLooksConfigured()) return null;
            try {
                const daily = await this.fetchFredBrentDailyFromApi(this.fredApiKey || process.env.FRED_API_KEY);
                if (!daily || daily.length < 20) return null;
                return {
                    ...this.aggregateFredDailyToMonthlyTrailing12(daily),
                    fredSource: 'api'
                };
            } catch (e) {
                console.warn('FRED API Brent fetch failed:', e.message || e);
                return null;
            }
        };

        const tryCsv = async () => {
            const daily = await this.fetchFredBrentDailyFromCsv();
            return {
                ...this.aggregateFredDailyToMonthlyTrailing12(daily),
                fredSource: 'csv'
            };
        };

        const fromApi = await tryApi();
        if (fromApi) return fromApi;

        try {
            return await tryCsv();
        } catch (e) {
            console.warn('FRED Brent CSV fetch failed:', e.message || e);
            return null;
        }
    }

    /** Static fallback when FRED CSV is unavailable (recent Brent levels, illustrative spacing). */
    getFallbackBrentMonthlyChartData() {
        return {
            values: [74.2, 74.9, 75.8, 76.4, 77.2, 78.1, 79.5, 81.2, 85.6, 88.9, 92.4, 96.1],
            labels: ["Apr '25", "May '25", "Jun '25", "Jul '25", "Aug '25", "Sep '25", "Oct '25", "Nov '25", "Dec '25", "Jan '26", "Feb '26", "Mar '26"],
            yMin: 68,
            yMax: 102,
            trailingMean: 82.5,
            usedFallback: true
        };
    }

    // Draw line chart (research articles = light axes; opts.onDarkPage = navy PDF page)
    // opts.fillArea: gradient-style fill under line (dark PDF). opts.referenceLine: { value, label }
    drawLineChart(doc, x, y, width, height, data, title, xLabels, yMin, yMax, source, opts = null) {
        const padding = 30;
        const chartWidth = width - (padding * 2);
        const chartHeight = height - (padding * 2);
        const chartX = x + padding;
        const chartY = y + padding;
        const onDark = opts && opts.onDarkPage;
        const pdfNavy = onDark ? NewsletterGenerator.getPdfNavyPalette() : null;

        const brandColors = onDark
            ? {
                primary: pdfNavy.gold,
                secondary: '#94c5ff',
                dark: '#e2e8f0',
                gray: '#94a3b8',
                lightGray: '#334155'
            }
            : {
                primary: '#1a365d',
                secondary: '#0066ff',
                dark: '#212529',
                gray: '#535353',
                lightGray: '#6a6a6a'
            };

        // Draw title
        doc.fillColor(brandColors.dark)
           .fontSize(11)
           .font('Helvetica-Bold')
           .text(title, x, y, { width: width, align: 'center' });

        const titleHeight = 18;
        const actualChartY = chartY + titleHeight;
        const actualChartHeight = chartHeight - titleHeight;

        // Draw axes
        doc.strokeColor(brandColors.gray)
           .lineWidth(1)
           .moveTo(chartX, actualChartY)
           .lineTo(chartX, actualChartY + actualChartHeight)
           .lineTo(chartX + chartWidth, actualChartY + actualChartHeight)
           .stroke();

        // Draw grid lines and Y-axis labels
        const ySteps = 5;
        for (let i = 0; i <= ySteps; i++) {
            const yPos = actualChartY + actualChartHeight - (i * actualChartHeight / ySteps);
            const value = yMin + (yMax - yMin) * (i / ySteps);

            doc.strokeColor(brandColors.lightGray)
               .lineWidth(0.5)
               .moveTo(chartX, yPos)
               .lineTo(chartX + chartWidth, yPos)
               .stroke();

            const labelValue = value.toFixed(1);
            doc.fillColor(brandColors.gray)
               .fontSize(7)
               .font('Helvetica')
               .text(labelValue, chartX - 35, yPos - 4, { align: 'right', width: 30 });
        }

        // Area fill + reference line + data line
        if (data.length > 1) {
            const stepX = chartWidth / (data.length - 1);
            const range = yMax - yMin;

            if (opts && opts.fillArea && range > 0) {
                const bottomY = actualChartY + actualChartHeight;
                const fillRgb = this.hexToRgb(onDark ? NewsletterGenerator.getPdfNavyPalette().gold : brandColors.primary);
                doc.save();
                doc.moveTo(chartX, bottomY);
                for (let i = 0; i < data.length; i++) {
                    const px = chartX + i * stepX;
                    const py = actualChartY + actualChartHeight - ((data[i] - yMin) / range * actualChartHeight);
                    doc.lineTo(px, py);
                }
                doc.lineTo(chartX + (data.length - 1) * stepX, bottomY);
                doc.lineTo(chartX, bottomY);
                if (fillRgb) {
                    doc.fillOpacity(onDark ? 0.14 : 0.09);
                    doc.fillColor(`rgb(${fillRgb.r},${fillRgb.g},${fillRgb.b})`);
                } else {
                    doc.fillOpacity(onDark ? 0.14 : 0.09);
                    doc.fillColor(brandColors.primary);
                }
                doc.fill();
                doc.restore();
                doc.fillOpacity(1);
            }

            if (opts && opts.referenceLine && opts.referenceLine.value != null && range > 0) {
                const rv = opts.referenceLine.value;
                if (rv >= yMin && rv <= yMax) {
                    const ry = actualChartY + actualChartHeight - ((rv - yMin) / range * actualChartHeight);
                    doc.save();
                    doc.strokeColor('#64748b')
                       .dash(4, { space: 2 })
                       .lineWidth(0.65)
                       .moveTo(chartX, ry)
                       .lineTo(chartX + chartWidth, ry)
                       .stroke();
                    doc.undash();
                    doc.fillColor('#94a3b8')
                       .fontSize(6.5)
                       .font('Helvetica-Bold')
                       .text(
                           opts.referenceLine.label || `12m avg ${rv.toFixed(1)}`,
                           chartX + chartWidth - 92,
                           ry - 10,
                           { width: 88, align: 'right' }
                       );
                    doc.restore();
                }
            }

            doc.strokeColor(brandColors.primary)
               .lineWidth(onDark ? 2.2 : 2);

            for (let i = 0; i < data.length - 1; i++) {
                const x1 = chartX + (i * stepX);
                const y1 = actualChartY + actualChartHeight - ((data[i] - yMin) / range * actualChartHeight);
                const x2 = chartX + ((i + 1) * stepX);
                const y2 = actualChartY + actualChartHeight - ((data[i + 1] - yMin) / range * actualChartHeight);

                doc.moveTo(x1, y1)
                   .lineTo(x2, y2)
                   .stroke();

                const dotR = onDark ? 3.2 : 2.5;
                doc.circle(x1, y1, dotR)
                   .fillColor(brandColors.primary)
                   .fill();
            }

            const lastX = chartX + ((data.length - 1) * stepX);
            const lastY = actualChartY + actualChartHeight - ((data[data.length - 1] - yMin) / range * actualChartHeight);
            const lastR = onDark ? 3.2 : 2.5;
            doc.circle(lastX, lastY, lastR)
               .fillColor(brandColors.primary)
               .fill();
        }

        // Draw X-axis labels
        if (xLabels && xLabels.length > 0) {
            const labelStep = chartWidth / Math.max(1, xLabels.length - 1);
            for (let i = 0; i < xLabels.length; i++) {
                const labelX = chartX + (i * labelStep);
                const labelWidth = Math.min(35, labelStep * 0.7);
                doc.fillColor(brandColors.gray)
                   .fontSize(7)
                   .font('Helvetica')
                   .text(xLabels[i], labelX - labelWidth / 2, actualChartY + actualChartHeight + 5, { width: labelWidth, align: 'center' });
            }
        }

        // Add source citation
        if (source) {
            const sourceY = actualChartY + actualChartHeight + 20;
            doc.fillColor(onDark ? '#64748b' : brandColors.lightGray)
               .fontSize(6.5)
               .font('Helvetica-Oblique')
               .text(`Source: ${source}`, x, sourceY, { width: width, align: 'center' });
            return height + 15;
        }

        return height;
    }

    // Draw bar chart (similar to research articles)
    drawBarChart(doc, x, y, width, height, data, title, labels, source, opts = null) {
        const padding = 30;
        const chartWidth = width - (padding * 2);
        const chartHeight = height - (padding * 2);
        const chartX = x + padding;
        const chartY = y + padding;
        const onDark = opts && opts.onDarkPage;
        
        const brandColors = {
            primary: '#1a365d',
            secondary: '#0066ff',
            dark: onDark ? '#e2e8f0' : '#212529',
            gray: onDark ? '#94a3b8' : '#535353',
            lightGray: onDark ? '#64748b' : '#6a6a6a'
        };
        
        // Draw title
        doc.fillColor(brandColors.dark)
           .fontSize(11)
           .font('Helvetica-Bold')
           .text(title, x, y, { width: width, align: 'center' });
        
        const titleHeight = 18;
        const actualChartY = chartY + titleHeight;
        const actualChartHeight = chartHeight - titleHeight;
        
        // Find max value
        const maxValue = Math.max(...data);
        const barWidth = chartWidth / data.length * 0.6;
        const barSpacing = chartWidth / data.length;
        
        // Draw axes
        doc.strokeColor(brandColors.gray)
           .lineWidth(1)
           .moveTo(chartX, actualChartY)
           .lineTo(chartX, actualChartY + actualChartHeight)
           .lineTo(chartX + chartWidth, actualChartY + actualChartHeight)
           .stroke();
        
        // Draw bars
        const rgb = this.hexToRgb(brandColors.primary);
        for (let i = 0; i < data.length; i++) {
            const barHeight = (data[i] / maxValue) * actualChartHeight;
            const barX = chartX + (i * barSpacing) + (barSpacing - barWidth) / 2;
            const barY = actualChartY + actualChartHeight - barHeight;
            
            doc.fillColor(`rgb(${rgb.r}, ${rgb.g}, ${rgb.b})`)
               .rect(barX, barY, barWidth, barHeight)
               .fill();
            
            // Draw value on top of bar (only if there's enough space)
            if (barHeight > 18) {
                doc.fillColor(brandColors.dark)
                   .fontSize(7.5)
                   .font('Helvetica-Bold')
                   .text(data[i].toFixed(1), barX, barY - 12, { width: barWidth, align: 'center' });
            }
            
            // Draw label
            if (labels && labels[i]) {
                doc.fillColor(brandColors.gray)
                   .fontSize(7)
                   .font('Helvetica')
                   .text(labels[i], barX, actualChartY + actualChartHeight + 5, { width: barWidth, align: 'center' });
            }
        }
        
        // Add source citation
        if (source) {
            const sourceY = actualChartY + actualChartHeight + 20;
            doc.fillColor(brandColors.lightGray)
               .fontSize(6.5)
               .font('Helvetica-Oblique')
               .text(`Source: ${source}`, x, sourceY, { width: width, align: 'center' });
            return height + 15;
        }
        
        return height;
    }

    drawLollipopChart(doc, x, y, width, height, data, title, labels, source, opts = null) {
        const onDark = opts && opts.onDarkPage;
        const n = onDark ? NewsletterGenerator.getPdfNavyPalette() : null;
        const brandColors = onDark
            ? {
                primary: n.gold,
                secondary: '#94c5ff',
                accent: '#fbbf24',
                success: '#15803d',
                danger: '#dc2626',
                dark: '#e2e8f0',
                gray: '#94a3b8',
                lightGray: '#64748b'
            }
            : {
                primary: '#1a365d',
                secondary: '#2c5282',
                accent: '#4299e1',
                success: '#22c55e',
                danger: '#ef4444',
                dark: '#1a202c',
                gray: '#6b7280',
                lightGray: '#9ca3af'
            };

        if (!data || data.length === 0) return height;

        doc.fillColor(brandColors.dark)
           .fontSize(11)
           .font('Helvetica-Bold')
           .text(title, x, y, { width, align: 'center' });

        const titleHeight = 18;
        const padding = 30;
        const chartX = x + padding;
        const chartY = y + padding;
        const chartWidth = width - (padding * 2);
        const chartHeight = height - (padding * 2) - titleHeight;

        const values = data.map(v => Number.isFinite(v) ? v : 0);
        let minValue = Math.min(...values);
        let maxValue = Math.max(...values);
        if (minValue > 0) minValue = 0;
        if (maxValue < 0) maxValue = 0;
        if (minValue === maxValue) {
            minValue -= 1;
            maxValue += 1;
        }

        const zeroY = chartY + chartHeight - ((0 - minValue) / (maxValue - minValue)) * chartHeight;

        // Axes
        doc.strokeColor(brandColors.gray)
           .lineWidth(1)
           .moveTo(chartX, chartY)
           .lineTo(chartX, chartY + chartHeight)
           .lineTo(chartX + chartWidth, chartY + chartHeight)
           .stroke();

        // Zero line
        doc.strokeColor(brandColors.lightGray)
           .lineWidth(0.7)
           .moveTo(chartX, zeroY)
           .lineTo(chartX + chartWidth, zeroY)
           .stroke();

        const dotRadius = 4;
        const spacing = chartWidth / values.length;

        for (let i = 0; i < values.length; i++) {
            const value = values[i];
            const dotX = chartX + spacing * i + spacing / 2;
            const dotY = chartY + chartHeight - ((value - minValue) / (maxValue - minValue)) * chartHeight;
            const lineColor = value >= 0 ? brandColors.success : brandColors.danger;

            doc.strokeColor(lineColor)
               .lineWidth(2)
               .moveTo(dotX, zeroY)
               .lineTo(dotX, dotY)
               .stroke();

            doc.fillColor(lineColor)
               .circle(dotX, dotY, dotRadius)
               .fill();

            doc.fillColor(brandColors.dark)
               .fontSize(7)
               .font('Helvetica-Bold')
               .text(`${value > 0 ? '+' : ''}${value.toFixed(1)}%`, dotX - 14, dotY - 12, { width: 28, align: 'center' });

            if (labels && labels[i]) {
                doc.fillColor(brandColors.gray)
                   .fontSize(7)
                   .font('Helvetica')
                   .text(labels[i], dotX - (spacing / 2), chartY + chartHeight + 5, { width: spacing, align: 'center' });
            }
        }

        if (source) {
            const sourceY = chartY + chartHeight + 20;
            doc.fillColor(brandColors.lightGray)
               .fontSize(6.5)
               .font('Helvetica-Oblique')
               .text(`Source: ${source}`, x, sourceY, { width, align: 'center' });
            return height + 15;
        }

        return height;
    }

    /**
     * Vertical column chart with signed values (zero line). For dark newsletter pages.
     * @returns approximate vertical space consumed below y (including title and optional source).
     */
    drawSignedVerticalBarChart(doc, x, y, width, height, values, labels, title, options = {}) {
        const onDark = options.onDarkPage !== false;
        const c = onDark
            ? {
                dark: '#e2e8f0',
                gray: '#94a3b8',
                lightGray: '#64748b',
                pos: '#38bdf8',
                neg: '#f87171',
                grid: '#334155'
            }
            : {
                dark: '#1a202c',
                gray: '#6b7280',
                lightGray: '#9ca3af',
                pos: '#2563eb',
                neg: '#dc2626',
                grid: '#e5e7eb'
            };

        const yMin = Number.isFinite(options.yMin) ? options.yMin : Math.min(0, ...values) * 1.05;
        const yMax = Number.isFinite(options.yMax) ? options.yMax : Math.max(0, ...values) * 1.05;
        const decimals = options.valueDecimals ?? 1;
        const source = options.source || '';

        const titleH = 20;
        const padX = 36;
        const padBottom = source ? 38 : 22;
        const chartTop = y + titleH;
        const chartH = height - titleH - padBottom;
        const chartX = x + padX;
        const chartW = width - padX * 2;
        const range = yMax - yMin || 1;

        const yForVal = (v) => chartTop + ((yMax - v) / range) * chartH;
        const zeroY = yForVal(0);

        doc.fillColor(c.dark)
           .fontSize(11)
           .font('Helvetica-Bold')
           .text(title, x, y, { width, align: 'center' });

        doc.strokeColor(c.grid)
           .lineWidth(0.5)
           .moveTo(chartX, chartTop)
           .lineTo(chartX, chartTop + chartH)
           .lineTo(chartX + chartW, chartTop + chartH)
           .stroke();

        doc.strokeColor(c.lightGray)
           .lineWidth(0.8)
           .moveTo(chartX, zeroY)
           .lineTo(chartX + chartW, zeroY)
           .stroke();

        const nBars = values.length;
        const slotW = chartW / nBars;
        const barW = Math.min(28, slotW * 0.55);

        for (let i = 0; i < nBars; i++) {
            const v = values[i];
            const topY = Math.min(zeroY, yForVal(v));
            const botY = Math.max(zeroY, yForVal(v));
            const barH = Math.max(botY - topY, v === 0 ? 1 : 0.5);
            const barX = chartX + i * slotW + (slotW - barW) / 2;
            doc.fillColor(v >= 0 ? c.pos : c.neg)
               .rect(barX, topY, barW, barH)
               .fill();

            const lbl = `${v > 0 ? '+' : ''}${v.toFixed(decimals)}%`;
            doc.fillColor(c.dark)
               .fontSize(6)
               .font('Helvetica-Bold')
               .text(lbl, barX - 4, topY - 11, { width: barW + 8, align: 'center' });

            if (labels && labels[i]) {
                doc.fillColor(c.gray)
                   .fontSize(5.5)
                   .font('Helvetica')
                   .text(labels[i], chartX + i * slotW + 2, chartTop + chartH + 4, {
                       width: slotW - 4,
                       align: 'center',
                       lineGap: 0.5
                   });
            }
        }

        if (source) {
            doc.fillColor(c.lightGray)
               .fontSize(6.5)
               .font('Helvetica-Oblique')
               .text(`Source: ${source}`, x, chartTop + chartH + 18, { width, align: 'center' });
        }

        return height + (source ? 4 : 0);
    }

    /**
     * Two 3×3 style-box matrices (1W vs YTD), side by side.
     */
    drawStyleBoxMatrices(doc, x, y, width, sectionTitle, matrix1W, matrixYtd, options = {}) {
        const onDark = options.onDarkPage !== false;
        const c = onDark
            ? {
                dark: '#e2e8f0',
                gray: '#94a3b8',
                headBg: '#1e3a5f',
                cell1W: '#1d4ed8',
                cellYtd: '#15803d',
                textNeg: '#fecaca',
                textPos: '#e0f2fe'
            }
            : {
                dark: '#1a202c',
                gray: '#4b5563',
                headBg: '#e5e7eb',
                cell1W: '#2563eb',
                cellYtd: '#16a34a',
                textNeg: '#991b1b',
                textPos: '#1e3a8a'
            };

        const rowLabs = ['L', 'M', 'S'];
        const colLabs = ['V', 'B', 'G'];
        const cellW = 46;
        const cellH = 22;
        const gap = 6;
        const gridW = colLabs.length * cellW + 28;
        const pairW = gridW * 2 + gap * 3;
        const startX = x + (width - pairW) / 2;

        let used = 0;
        doc.fillColor(c.dark)
           .fontSize(10.5)
           .font('Helvetica-Bold')
           .text(sectionTitle, x, y, { width, align: 'center' });
        used += 16;

        const drawGrid = (gx, gy, subtitle, mat, fillHex) => {
            doc.fillColor(c.gray)
               .fontSize(8)
               .font('Helvetica-Bold')
               .text(subtitle, gx, gy, { width: gridW, align: 'center' });
            let yy = gy + 14;
            colLabs.forEach((cl, ci) => {
                doc.fillColor(onDark ? '#f8fafc' : '#111827')
                   .fontSize(7)
                   .font('Helvetica-Bold')
                   .text(cl, gx + 26 + ci * cellW, yy + 5, { width: cellW - 4, align: 'center' });
            });
            yy += 18;
            rowLabs.forEach((rl, ri) => {
                doc.fillColor(c.gray)
                   .fontSize(7)
                   .font('Helvetica-Bold')
                   .text(rl, gx + 4, yy + 6, { width: 18, align: 'center' });
                colLabs.forEach((_, ci) => {
                    const v = mat[ri][ci];
                    const cx = gx + 26 + ci * cellW;
                    doc.save();
                    doc.opacity(0.35);
                    doc.fillColor(fillHex).rect(cx, yy, cellW - 2, cellH - 2).fill();
                    doc.restore();
                    doc.strokeColor('#475569').lineWidth(0.4).rect(cx, yy, cellW - 2, cellH - 2).stroke();
                    doc.fillColor(v >= 0 ? c.textPos : c.textNeg)
                       .fontSize(8)
                       .font('Helvetica-Bold')
                       .text(`${v > 0 ? '+' : ''}${v.toFixed(1)}`, cx, yy + 5, { width: cellW - 2, align: 'center' });
                });
                yy += cellH;
            });
            return yy;
        };

        const y0 = y + used;
        const end1 = drawGrid(startX, y0, '1 week (%)', matrix1W, c.cell1W);
        const end2 = drawGrid(startX + gridW + gap * 2, y0, 'YTD (%)', matrixYtd, c.cellYtd);
        used += Math.max(end1, end2) - y0 + 10;

        if (options.source) {
            doc.fillColor(onDark ? '#64748b' : '#6b7280')
               .fontSize(6.5)
               .font('Helvetica-Oblique')
               .text(`Source: ${options.source}`, x, y + used, { width, align: 'center' });
            used += 14;
        }

        return used;
    }

    /**
     * Two side-by-side vertical signed bar panels (e.g. S&P 500 sectors 1W vs YTD).
     */
    drawTwinVerticalSectorCharts(
        doc,
        x,
        y,
        width,
        height,
        rows,
        leftTitle,
        rightTitle,
        yMinL,
        yMaxL,
        yMinR,
        yMaxR,
        options = {}
    ) {
        const onDark = options.onDarkPage !== false;
        const c = onDark
            ? {
                dark: '#e2e8f0',
                gray: '#94a3b8',
                lightGray: '#64748b',
                pos: '#38bdf8',
                neg: '#f87171',
                grid: '#334155'
            }
            : {
                dark: '#1a202c',
                gray: '#6b7280',
                lightGray: '#9ca3af',
                pos: '#2563eb',
                neg: '#dc2626',
                grid: '#e5e7eb'
            };

        const source = options.source || '';
        const title = options.sectionTitle || 'S&P 500 sector returns';
        const titleBlock = 24;
        const gapMid = 14;
        const padBottom = source ? 32 : 22;
        const chartTop = y + titleBlock + 8;
        const chartH = height - titleBlock - 8 - padBottom;
        const panelW = (width - gapMid) / 2 - 8;
        const n = rows.length;

        doc.fillColor(c.dark)
           .fontSize(10.5)
           .font('Helvetica-Bold')
           .text(title, x, y, { width, align: 'center' });

        const drawPanel = (px, ptitle, vals, vmin, vmax) => {
            const range = vmax - vmin || 1;
            const yForVal = (v) => chartTop + ((vmax - v) / range) * chartH;
            const zeroY = yForVal(0);
            const chartX = px;
            const chartW = panelW;

            doc.fillColor(c.gray)
               .fontSize(8)
               .font('Helvetica-Bold')
               .text(ptitle, chartX, y + titleBlock - 2, { width: chartW, align: 'center' });

            doc.strokeColor(c.grid)
               .lineWidth(0.5)
               .moveTo(chartX, chartTop)
               .lineTo(chartX, chartTop + chartH)
               .lineTo(chartX + chartW, chartTop + chartH)
               .stroke();
            doc.strokeColor(c.lightGray)
               .lineWidth(0.7)
               .moveTo(chartX, zeroY)
               .lineTo(chartX + chartW, zeroY)
               .stroke();

            const slotW = chartW / n;
            const barW = Math.min(16, slotW * 0.5);
            vals.forEach((v, i) => {
                const topY = Math.min(zeroY, yForVal(v));
                const botY = Math.max(zeroY, yForVal(v));
                const barH = Math.max(botY - topY, 0.5);
                const barX = chartX + i * slotW + (slotW - barW) / 2;
                doc.fillColor(v >= 0 ? c.pos : c.neg).rect(barX, topY, barW, barH).fill();
                doc.fillColor(c.dark)
                   .fontSize(5)
                   .font('Helvetica-Bold')
                   .text(`${v > 0 ? '+' : ''}${v.toFixed(1)}%`, barX - 2, topY - 9, { width: barW + 4, align: 'center' });
            });

            rows.forEach((row, i) => {
                const short = row[0];
                doc.fillColor(c.gray)
                   .fontSize(4.5)
                   .font('Helvetica')
                   .text(short, chartX + i * slotW + 1, chartTop + chartH + 2, {
                       width: slotW - 2,
                       align: 'center',
                       lineGap: 0
                   });
            });
        };

        const leftX = x + 4;
        const rightX = x + 8 + panelW + gapMid;
        const vals1w = rows.map((r) => r[1]);
        const valsYtd = rows.map((r) => r[2]);
        drawPanel(leftX, leftTitle, vals1w, yMinL, yMaxL);
        drawPanel(rightX, rightTitle, valsYtd, yMinR, yMaxR);

        if (source) {
            doc.fillColor(c.lightGray)
               .fontSize(6.5)
               .font('Helvetica-Oblique')
               .text(`Source: ${source}`, x, chartTop + chartH + 14, { width, align: 'center' });
        }

        return height + (source ? 6 : 0);
    }

    drawSectorReversalChart(doc, x, y, width, height) {
        const brandColors = {
            primary: '#1a365d',
            secondary: '#2c5282',
            accent: '#4299e1',
            positive: '#1f83ff',
            negative: '#e11d48',
            dark: '#1a202c',
            gray: '#6b7280',
            lightGray: '#d1d5db'
        };

        const title = 'Reversal of fortune: S&P sectors';
        const subtitle = 'Performance over consecutive ten-week periods (%)';
        const leftTitle = 'Aug 15 - Oct 28 2025';
        const rightTitle = 'Oct 29 - Jan 15 2026';

        const sectors = [
            'Materials',
            'Healthcare',
            'Energy',
            'Staples',
            'Industrials',
            'Financials',
            'Real estate',
            'Communications',
            'Consumer discretionary',
            'Utilities',
            'Info tech'
        ];

        // Approximate values to match the visual layout
        const period1 = [-2.0, 6.0, 2.5, -3.0, 2.8, 1.2, 1.0, 8.0, 5.0, 5.5, 12.0];
        const period2 = [10.0, 8.0, 7.2, 6.3, 6.0, 4.0, 3.5, 3.0, 2.0, -2.5, -5.0];

        doc.fillColor(brandColors.primary)
           .fontSize(14)
           .font('Helvetica-Bold')
           .text(title, x, y, { width, align: 'left' });

        doc.fillColor(brandColors.gray)
           .fontSize(10)
           .font('Helvetica')
           .text(subtitle, x, y + 18, { width, align: 'left' });

        const chartTop = y + 62;
        const chartHeight = height - 72;
        const rowHeight = chartHeight / sectors.length;
        const panelGap = 20;
        const labelColumnWidth = 120;
        const panelWidth = (width - labelColumnWidth - panelGap) / 2;
        const maxValue = 12;
        const minValue = -5;

        const drawPanel = (panelX, panelTitle, values) => {
            doc.fillColor(brandColors.dark)
               .fontSize(10)
               .font('Helvetica-Bold')
               .text(panelTitle, panelX, chartTop - 18, { width: panelWidth, align: 'center' });

            const zeroX = panelX + ((0 - minValue) / (maxValue - minValue)) * panelWidth;

            // Grid lines
            [-5, 0, 5, 10].forEach((tick) => {
                const tickX = panelX + ((tick - minValue) / (maxValue - minValue)) * panelWidth;
                doc.strokeColor(brandColors.lightGray)
                   .lineWidth(0.6)
                   .moveTo(tickX, chartTop)
                   .lineTo(tickX, chartTop + chartHeight)
                   .stroke();
            });

            // Zero line
            doc.strokeColor(brandColors.gray)
               .lineWidth(1)
               .moveTo(zeroX, chartTop)
               .lineTo(zeroX, chartTop + chartHeight)
               .stroke();

            // Bars
            values.forEach((value, idx) => {
                const barY = chartTop + idx * rowHeight + rowHeight * 0.2;
                const barHeight = rowHeight * 0.6;
                const barX = value >= 0 ? zeroX : panelX + ((value - minValue) / (maxValue - minValue)) * panelWidth;
                const barWidth = Math.abs(value) / (maxValue - minValue) * panelWidth;
                const barColor = value >= 0 ? brandColors.positive : brandColors.negative;

                doc.fillColor(barColor)
                   .rect(barX, barY, barWidth, barHeight)
                   .fill();
            });

            // X-axis tick labels
            doc.fillColor(brandColors.gray)
               .fontSize(7)
               .font('Helvetica');
            [-5, 0, 5, 10].forEach((tick) => {
                const tickX = panelX + ((tick - minValue) / (maxValue - minValue)) * panelWidth;
                doc.text(`${tick}%`, tickX - 10, chartTop + chartHeight + 4, { width: 20, align: 'center' });
            });
        };

        // Sector labels
        doc.fillColor(brandColors.dark)
           .fontSize(9)
           .font('Helvetica');
        sectors.forEach((sector, idx) => {
            const textY = chartTop + idx * rowHeight + rowHeight * 0.2;
            doc.text(sector, x, textY, { width: labelColumnWidth - 5, align: 'left' });
        });

        const panelsX = x + labelColumnWidth;
        drawPanel(panelsX, leftTitle, period1);
        drawPanel(panelsX + panelWidth + panelGap, rightTitle, period2);
        
        return height;
    }

    // Get relevant chart data for a specific catalyst
    getRelevantChartDataForCatalyst(catalyst, marketData) {
        const title = (catalyst.title || '').toLowerCase();
        const description = (catalyst.description || '').toLowerCase();
        const combined = title + ' ' + description;
        
        // Gold/Precious Metals catalyst
        if (combined.includes('gold') || combined.includes('precious metal') || combined.includes('safe-haven')) {
            const goldData = marketData.find(d => d.name.includes('Gold') || d.symbol === 'GLD');
            const relatedAssets = marketData.filter(d => 
                d.name.includes('Silver') || d.name.includes('Platinum') || 
                d.name.includes('Commodity') || d.symbol === 'GLD'
            ).slice(0, 3);
            
            if (goldData) {
                const assets = [goldData, ...relatedAssets].slice(0, 3);
                return {
                    title: 'Precious Metals Performance (1W)',
                    data: assets.map(d => d.oneWeekPerf),
                    labels: assets.map(d => d.symbol || d.name.substring(0, 6))
                };
            }
        }
        
        // Bond/Treasury/Fed catalyst
        if (combined.includes('bond') || combined.includes('treasury') || combined.includes('fed') || 
            combined.includes('federal reserve') || combined.includes('interest rate') || 
            combined.includes('yield') || combined.includes('monetary policy')) {
            const bondAssets = marketData.filter(d => 
                d.name.includes('Treasury') || d.name.includes('Bond') || 
                d.symbol === 'TLT' || d.symbol === 'LQD'
            ).slice(0, 3);
            
            if (bondAssets.length > 0) {
                return {
                    title: 'Fixed Income Performance (1W)',
                    data: bondAssets.map(d => d.oneWeekPerf),
                    labels: bondAssets.map(d => d.symbol || d.name.substring(0, 6))
                };
            }
        }
        
        // Equity/Stock market catalyst
        if (combined.includes('equity') || combined.includes('stock') || combined.includes('s&p') || 
            combined.includes('nasdaq') || combined.includes('market') || combined.includes('index')) {
            const equityAssets = marketData.filter(d => 
                d.name.includes('S&P') || d.name.includes('Nasdaq') || 
                d.symbol === 'SPY' || d.symbol === 'QQQ'
            ).slice(0, 3);
            
            if (equityAssets.length > 0) {
                return {
                    title: 'Equity Markets Performance (1W)',
                    data: equityAssets.map(d => d.oneWeekPerf),
                    labels: equityAssets.map(d => d.symbol || d.name.substring(0, 6))
                };
            }
        }
        
        // International/Global markets catalyst
        if (combined.includes('international') || combined.includes('global') || combined.includes('japan') || 
            combined.includes('nikkei') || combined.includes('europe') || combined.includes('china') ||
            combined.includes('hang seng') || combined.includes('stoxx')) {
            const intlAssets = marketData.filter(d => 
                d.name.includes('Nikkei') || d.name.includes('Hang Seng') || 
                d.name.includes('STOXX') || d.name.includes('CSI') ||
                d.symbol === 'EWJ' || d.symbol === 'FEZ'
            ).slice(0, 3);
            
            if (intlAssets.length > 0) {
                return {
                    title: 'International Markets Performance (1W)',
                    data: intlAssets.map(d => d.oneWeekPerf),
                    labels: intlAssets.map(d => d.symbol || d.name.substring(0, 6))
                };
            }
        }
        
        // Bitcoin/Crypto catalyst
        if (combined.includes('bitcoin') || combined.includes('crypto') || combined.includes('digital asset')) {
            const cryptoData = marketData.find(d => d.name.includes('Bitcoin') || d.symbol === 'BTCUSD');
            
            if (cryptoData) {
                // Show crypto vs other risk assets
                const riskAssets = marketData.filter(d => 
                    d.name.includes('Bitcoin') || d.name.includes('S&P') || 
                    d.name.includes('Nasdaq') || d.symbol === 'BTCUSD' || d.symbol === 'SPY' || d.symbol === 'QQQ'
                ).slice(0, 3);
                
                return {
                    title: 'Crypto & Risk Assets Performance (1W)',
                    data: riskAssets.map(d => d.oneWeekPerf),
                    labels: riskAssets.map(d => d.symbol || d.name.substring(0, 6))
                };
            }
        }
        
        // Earnings/Corporate catalyst
        if (combined.includes('earnings') || combined.includes('corporate') || combined.includes('profit')) {
            const equityAssets = marketData.filter(d => 
                d.name.includes('S&P') || d.name.includes('Nasdaq') || 
                d.symbol === 'SPY' || d.symbol === 'QQQ'
            ).slice(0, 3);
            
            if (equityAssets.length > 0) {
                return {
                    title: 'Equity Markets Performance (1W)',
                    data: equityAssets.map(d => d.oneWeekPerf),
                    labels: equityAssets.map(d => d.symbol || d.name.substring(0, 6))
                };
            }
        }
        
        // Default: Show top 3 movers relevant to the catalyst theme
        // Try to find assets mentioned in the catalyst
        const mentionedAssets = [];
        marketData.forEach(d => {
            if (combined.includes(d.name.toLowerCase()) || combined.includes(d.symbol.toLowerCase())) {
                mentionedAssets.push(d);
            }
        });
        
        if (mentionedAssets.length > 0) {
            return {
                title: 'Relevant Assets Performance (1W)',
                data: mentionedAssets.slice(0, 3).map(d => d.oneWeekPerf),
                labels: mentionedAssets.slice(0, 3).map(d => d.symbol || d.name.substring(0, 6))
            };
        }
        
        // Fallback: Top 3 performers overall
        const sortedData = [...marketData].sort((a, b) => Math.abs(b.oneWeekPerf) - Math.abs(a.oneWeekPerf));
        const top3Data = sortedData.slice(0, 3);
        
        if (top3Data.length > 0) {
            return {
                title: 'Top Performers (1W)',
                data: top3Data.map(d => d.oneWeekPerf),
                labels: top3Data.map(d => d.symbol || d.name.substring(0, 6))
            };
        }
        
        return null;
    }

    // Render text with bold keywords (for executive summary)
    renderTextWithBoldKeywords(doc, text, x, y, width, color, fontSize, lineGap) {
        // Important keywords/phrases to bold - ordered by specificity (more specific first)
        const keywordPatterns = [
            // Performance percentages (most specific first)
            /\+\d+\.\d+%/g,  // Positive percentages like +2.5%
            /-\d+\.\d+%/g,   // Negative percentages like -1.2%
            /\d+\.\d+%/g,    // Any percentage
            // Asset names (common ones)
            /\b(S&P 500|Nasdaq|Dow Jones|Bitcoin|Gold|Treasury|Bond|Equity|Equities|SPY|QQQ|GLD|TLT)\b/gi,
            // Market sentiment words
            /\b(rally|surge|decline|plunge|gains|losses|bullish|bearish|mixed|volatility|momentum)\b/gi,
            // Key financial terms
            /\b(Federal Reserve|Fed|FOMC|inflation|deflation|GDP|earnings|revenue|growth|recession)\b/gi,
            // Time periods
            /\b(weekly|monthly|quarterly|yearly|annual|1W|1M|6M|1Y)\b/gi,
            // Directional words
            /\b(rose|fell|climbed|dropped|increased|decreased|up|down|higher|lower)\b/gi
        ];
        
        // Find all matches with their positions
        const allMatches = [];
        keywordPatterns.forEach((pattern, patternIndex) => {
            // Reset regex lastIndex
            pattern.lastIndex = 0;
            let match;
            while ((match = pattern.exec(text)) !== null) {
                allMatches.push({
                    start: match.index,
                    end: match.index + match[0].length,
                    text: match[0],
                    patternIndex: patternIndex // Lower index = more specific pattern
                });
            }
        });
        
        // Sort by position, then by pattern specificity (lower patternIndex = more specific)
        allMatches.sort((a, b) => {
            if (a.start !== b.start) return a.start - b.start;
            return a.patternIndex - b.patternIndex;
        });
        
        // Remove overlapping matches (keep more specific ones)
        const nonOverlappingMatches = [];
        allMatches.forEach(match => {
            const overlaps = nonOverlappingMatches.some(existing => 
                (match.start < existing.end && match.end > existing.start)
            );
            if (!overlaps) {
                nonOverlappingMatches.push(match);
            }
        });
        
        // Re-sort by position after removing overlaps
        nonOverlappingMatches.sort((a, b) => a.start - b.start);
        
        // Build segments array
        const segments = [];
        let lastIndex = 0;
        
        nonOverlappingMatches.forEach(match => {
            // Add text before match
            if (match.start > lastIndex) {
                const beforeText = text.substring(lastIndex, match.start);
                if (beforeText.length > 0) {
                    segments.push({
                        text: beforeText,
                        isBold: false
                    });
                }
            }
            // Add matched text
            segments.push({
                text: match.text,
                isBold: true
            });
            lastIndex = match.end;
        });
        
        // Add remaining text
        if (lastIndex < text.length) {
            const remainingText = text.substring(lastIndex);
            if (remainingText.length > 0) {
                segments.push({
                    text: remainingText,
                    isBold: false
                });
            }
        }
        
        // If no matches found, render as normal text
        if (segments.length === 0) {
            doc.fillColor(color)
               .fontSize(fontSize)
               .font('Helvetica')
               .text(text, x, y, { width, lineGap, align: 'justify' });
            return;
        }
        
        // Render segments with appropriate formatting using continued flag
        doc.fillColor(color)
           .fontSize(fontSize);
        
        segments.forEach((segment, index) => {
            if (segment.text.trim().length === 0 && segment.text.length === 0) return;
            
            const font = segment.isBold ? 'Helvetica-Bold' : 'Helvetica';
            const isLast = index === segments.length - 1;
            
            if (index === 0) {
                // First segment - specify position
                doc.font(font)
                   .text(segment.text, x, y, { 
                       width, 
                       lineGap, 
                       align: 'justify',
                       continued: !isLast
                   });
            } else {
                // Subsequent segments - use continued
                doc.font(font)
                   .text(segment.text, { 
                       width, 
                       lineGap, 
                       align: 'justify',
                       continued: !isLast
                   });
            }
        });
    }

    // Get latest 3 research articles with titles, recaps, and links
    getLatestArticles() {
        // Latest 3 articles from the research page
        return [
            {
                title: 'Post March FOMC: Hold, SEP, and Portfolio Positioning',
                recap: 'The March 2026 FOMC held rates with a dissent for a cut; SEP inflation forecasts rose while the median policy path was steady. We summarize implications for duration, quality equities, and hedges.',
                link: 'https://www.avantasresearch.com/research-article.html?article=post-march-fomc'
            },
            {
                title: 'Quality vs. Value in a Late Cycle Soft Landing',
                recap: 'Late cycle conditions reward balance sheet strength as policy uncertainty stays elevated. We outline how quality factors tend to lead in this regime while value can work tactically around rate cut expectations.',
                link: 'https://www.avantasresearch.com/research.html'
            },
            {
                title: 'US Earnings Breadth vs. Index Concentration',
                recap: 'Leadership is still concentrated and breadth remains uneven. This piece tracks equal weight performance and identifies the earnings catalysts needed for a broader, more durable advance.',
                link: 'https://www.avantasresearch.com/research.html'
            }
        ];
    }

    // Draw asset class impact table (from research articles)
    drawAssetClassImpactTable(doc, x, y, width, height, assetViews, source, theme = null) {
        if (!assetViews || assetViews.length === 0) {
            return 50;
        }
        
        const brandColors = {
            primary: theme?.header || '#1a365d',
            secondary: '#0066ff',
            dark: theme?.text || '#212529',
            gray: theme?.textMuted || '#535353',
            lightGray: theme?.textMuted || '#6a6a6a'
        };
        const rowStroke = theme?.stroke || '#E0E0E0';

        // Larger layout for readability when the page has room (Market Outlook section)
        const padding = 24;
        const titleFontSize = 17;
        const titleBlockH = 28;
        const legendBoxW = 20;
        const legendBoxH = 14;
        const legendFontSize = 10;
        const headerFontSize = 11.5;
        const assetNameFontSize = 10.5;
        const commentaryFontSize = 10;
        const commentaryLineGap = 4;
        const viewNumFontSize = 9.5;
        const sourceFontSize = 8.5;
        const barHeight = 18;
        const colGap = 22;

        const tableX = x + padding;
        const tableY = y + padding;
        const tableWidth = width - padding * 2;

        // Draw title
        doc.fillColor(brandColors.dark)
           .fontSize(titleFontSize)
           .font('Helvetica-Bold')
           .text('Asset Class Impact of the Week', x, y, { width: width, align: 'center' });

        const actualTableY = tableY + titleBlockH;

        // Draw legend (wider spacing for larger labels)
        const legendY = actualTableY + 8;
        const legendX = tableX;

        doc.fillColor('#FF6B6B')
           .rect(legendX, legendY, legendBoxW, legendBoxH)
           .fill();
        doc.fillColor(brandColors.dark)
           .fontSize(legendFontSize)
           .font('Helvetica')
           .text('Underweight', legendX + legendBoxW + 6, legendY + 2);

        const leg2 = legendX + 118;
        doc.fillColor('#CCCCCC')
           .rect(leg2, legendY, legendBoxW, legendBoxH)
           .fill();
        doc.fillColor(brandColors.dark)
           .fontSize(legendFontSize)
           .font('Helvetica')
           .text('Neutral', leg2 + legendBoxW + 6, legendY + 2);

        const leg3 = legendX + 218;
        doc.fillColor('#FFA500')
           .rect(leg3, legendY, legendBoxW, legendBoxH)
           .fill();
        doc.fillColor(brandColors.dark)
           .fontSize(legendFontSize)
           .font('Helvetica')
           .text('Overweight', leg3 + legendBoxW + 6, legendY + 2);

        const tableStartY = legendY + legendBoxH + 22;
        const assetColWidth = 148;
        const viewColWidth = 128;
        const commentColWidth = tableWidth - assetColWidth - viewColWidth - colGap;

        // Draw header row
        const headerY = tableStartY;
        const headerUnderlineY = headerY + 16;
        doc.fillColor(brandColors.primary)
           .fontSize(headerFontSize)
           .font('Helvetica-Bold')
           .text('Asset', tableX, headerY);
        doc.text('View', tableX + assetColWidth + 10, headerY);
        doc.text('Commentary', tableX + assetColWidth + viewColWidth + colGap, headerY);

        doc.strokeColor(brandColors.primary)
           .lineWidth(1)
           .moveTo(tableX, headerUnderlineY)
           .lineTo(tableX + tableWidth, headerUnderlineY)
           .stroke();

        let currentY = headerUnderlineY + 12;
        const centerIndex = 7;

        assetViews.forEach((asset) => {
            doc.fontSize(commentaryFontSize).font('Helvetica');
            const commentaryBlockH = doc.heightOfString(asset.commentary, {
                width: commentColWidth,
                lineGap: commentaryLineGap,
                align: 'justify'
            });
            const barBlockH = barHeight + 14;
            const rowH = Math.max(72, Math.max(commentaryBlockH, barBlockH) + 14);

            doc.fillColor(brandColors.dark)
               .fontSize(assetNameFontSize)
               .font('Helvetica')
               .text(asset.asset, tableX, currentY, { width: assetColWidth });

            const barX = tableX + assetColWidth + 10;
            const barY = currentY;
            const segmentWidth = viewColWidth / 15;

            for (let i = 0; i < 15; i++) {
                doc.fillColor('#CCCCCC')
                   .rect(barX + i * segmentWidth, barY, segmentWidth, barHeight)
                   .fill();
            }

            const viewValue = asset.view || 0;
            let color = '#CCCCCC';
            let numSegs = 0;
            let startSeg = centerIndex;

            if (viewValue < 0) {
                color = '#FF6B6B';
                numSegs = Math.abs(viewValue);
                startSeg = centerIndex - numSegs;
            } else if (viewValue > 0) {
                color = '#FFA500';
                numSegs = viewValue;
                startSeg = centerIndex + 1;
            }

            for (let i = 0; i < numSegs; i++) {
                const segIndex = startSeg + i;
                if (segIndex >= 0 && segIndex < 15) {
                    doc.fillColor(color)
                       .rect(barX + segIndex * segmentWidth, barY, segmentWidth, barHeight)
                       .fill();
                }
            }

            if (viewValue !== 0) {
                const centerOfSegments =
                    barX + (startSeg + (numSegs - 1) / 2) * segmentWidth + segmentWidth / 2;
                doc.fillColor(brandColors.dark)
                   .fontSize(viewNumFontSize)
                   .font('Helvetica-Bold')
                   .text(
                       (viewValue > 0 ? '+' : '') + viewValue,
                       centerOfSegments - 8,
                       barY + barHeight + 4,
                       { width: 16, align: 'center' }
                   );
            }

            const commentX = tableX + assetColWidth + viewColWidth + colGap;
            doc.fillColor(brandColors.gray)
               .fontSize(commentaryFontSize)
               .font('Helvetica')
               .text(asset.commentary, commentX, currentY, {
                   width: commentColWidth,
                   lineGap: commentaryLineGap,
                   align: 'justify'
               });

            doc.strokeColor(rowStroke)
               .lineWidth(0.5)
               .moveTo(tableX, currentY + rowH)
               .lineTo(tableX + tableWidth, currentY + rowH)
               .stroke();

            currentY += rowH;
        });

        if (source) {
            const sourceY = currentY + 18;
            doc.fillColor(brandColors.lightGray)
               .fontSize(sourceFontSize)
               .font('Helvetica-Oblique')
               .text(`Source: ${source}`, x, sourceY, { width: width, align: 'center' });
            return sourceY - y + 28;
        }

        return currentY - y + 28;
    }

    /**
     * Vertical space needed for drawAssetClassImpactTable (same row math as draw).
     * Used to preflight addPage so the table + source stay on one sheet (avoids orphan “Source:” on the next page).
     */
    estimateAssetClassImpactTableHeight(doc, assetViews, width = 500) {
        if (!assetViews || assetViews.length === 0) {
            return 50;
        }
        const padding = 24;
        const titleBlockH = 28;
        const legendBoxH = 14;
        const commentaryFontSize = 10;
        const commentaryLineGap = 4;
        const barHeight = 18;
        const colGap = 22;
        const tableWidth = width - padding * 2;
        const assetColWidth = 148;
        const viewColWidth = 128;
        const commentColWidth = tableWidth - assetColWidth - viewColWidth - colGap;
        let h =
            padding +
            titleBlockH +
            8 +
            legendBoxH +
            22 +
            16 +
            12;
        doc.fontSize(commentaryFontSize).font('Helvetica');
        assetViews.forEach((asset) => {
            const commentaryBlockH = doc.heightOfString(asset.commentary, {
                width: commentColWidth,
                lineGap: commentaryLineGap,
                align: 'justify'
            });
            const barBlockH = barHeight + 14;
            const rowH = Math.max(72, Math.max(commentaryBlockH, barBlockH) + 14);
            h += rowH;
        });
        h += 18 + 22;
        return h;
    }

    /** Monday to Friday range label (e.g. Mar 24 to Mar 28, 2026) for report-style headers */
    getWeekDateRangeLabel(d = new Date()) {
        const day = d.getDay();
        const diffToMon = day === 0 ? -6 : 1 - day;
        const mon = new Date(d);
        mon.setDate(d.getDate() + diffToMon);
        const fri = new Date(mon);
        fri.setDate(mon.getDate() + 4);
        const fmt = (x) => x.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
        return `${fmt(mon)} to ${fmt(fri)}`;
    }

    /**
     * Strip hyphen/dash-heavy typography from PDF copy (unicode hyphens, em/en dashes).
     * Does not alter API ticker strings; call on our own narrative blocks.
     */
    normalizePdfHyphens(s) {
        if (typeof s !== 'string') return s;
        return s
            .replace(/\u2011/g, ' ')
            .replace(/—/g, ', ')
            .replace(/\s+,/g, ',')
            .replace(/–/g, ' to ')
            .replace(/\bCross-asset\b/gi, 'Cross asset')
            .replace(/\(([^)]+)-([^)]+)\)/g, '($1/$2)');
    }

    /**
     * Format a signed percentage string for PDF with exactly one decimal place.
     * Accepts "+3.56%", "-3.56%", plain numbers, or numeric strings.
     */
    formatPctOneDecimal(input) {
        if (input == null || input === '') return '';
        const n =
            typeof input === 'number'
                ? input
                : parseFloat(String(input).replace(/[^0-9.-]/g, ''));
        if (!Number.isFinite(n)) return String(input);
        return `${n >= 0 ? '+' : ''}${n.toFixed(1)}%`;
    }

    buildRegionalSpotlightParagraphs(marketData, catalysts, reportDateKey = '') {
        const isLateMar2026 = reportDateKey === '2026-03-28' || reportDateKey === '2026-03-29';
        const isEarlyApr2026 = reportDateKey === '2026-04-05';
        let rot = 0;
        if (reportDateKey && reportDateKey.length >= 8) {
            rot =
                reportDateKey.split(/[-/]/).reduce((acc, part) => acc + (parseInt(part, 10) || 0), 0) % 4;
        } else {
            rot = new Date().getDate() % 4;
        }

        const usLate = [
            `United States: Fed communication into mid 2026 still stresses data dependence; markets price only shallow cuts unless payrolls soften without a growth accident. Equity leadership remains narrow, with AI linked capex absorbing a large share of incremental corporate spending.`,
            `United States: Real yields and the dollar still gate how far gold and EM can rally together; when the dollar firms, regional equity stories diverge quickly. Quality balance sheets and pricing power remain the default tilt when rates stay volatile.`,
            `United States: Index concentration in megacap technology is a structural talking point: equal weight and factor sleeves are partly a hedge against single name dominance, not just a value call.`,
            `United States: Credit and regional bank sentiment still track the front end of the curve; when bills stay rich, risk appetite in small caps and cyclicals tends to wax and wane with every data print.`
        ];
        const intlLate = [
            `Europe: Peripheral spreads and bank funding have been calm relative to prior cycles, but energy security jumps to the top of the agenda whenever Middle East risk spikes. Japan: fiscal expansion and governance reform still underpin the domestic equity story. Asia and EM: China policy and trade headlines remain the swing factor for regional risk.`,
            `Europe: ECB pricing and core inflation still anchor duration trades; energy shocks feed headline CPI faster than core. Japan: yen moves can dominate foreign investor returns in short windows. Asia and EM: India and parts of ASEAN benefit when oil spikes are contained and the dollar does not run away.`,
            `Europe: Defence and industrial spending narratives recur whenever geopolitical risk rises; valuations already embed a cyclical recovery in places. Japan: corporate governance improvements remain a structural support for listings. Asia and EM: export led economies remain sensitive to U.S. consumer momentum and shipping costs.`,
            `Europe: Strategic autonomy and industrial policy are no longer fringe topics in sector allocation. Japan: lifers and real assets feature in inflation aware hedges. Asia and EM: FX policy and capital controls still differentiate China from freer floating markets in stress episodes.`
        ];
        const altLate = [
            `Commodities: Brent embeds Gulf risk; gold trades as a real rate and geopolitical hedge. Credit: investment grade carry is attractive only with explicit duration limits; high yield remains more equity like in drawdowns.`,
            `Commodities: Oil and shipping quotes are the first screen for supply disruption; refined products can move before crude stabilizes. Credit: LQD and IG spreads often widen with equity vol before defaults rise.`,
            `Commodities: Gold’s run has left it vulnerable to real yield spikes; silver and platinum sometimes amplify the move. Credit: front end rates matter more for funding stress than the long bond in late cycle.`,
            `Commodities: LNG and freight can dislocate even when crude mean reverts; watch inventories and refinery runs. Credit: crossover names are the first to reprice when liquidity thins.`
        ];
        const techLate = [
            `Cross asset: leadership is rotating week to week; use the performance table for numbers, not this box. Fragmentation favours diversification across regions and factors instead of one U.S. beta.`,
            `Cross asset: when oil and rates move together against growth, style and sector outcomes split sharply; defensives do not always behave like bonds.`,
            `Cross asset: liquidity pockets can hide in money markets while risk assets reprice; watch funding stress more than equity sentiment headlines alone.`,
            `Cross asset: correlations are unstable in regime shifts; risk parity sleeves need explicit guardrails when inflation and geopolitics dominate.`
        ];

        const usDefault = [
            `United States: Large cap benchmarks still take their cue from AI capex narratives and the path of short rates; breadth remains a recurring concern when megacaps absorb most incremental flows.`,
            `United States: The Fed’s reaction function is still the master variable for dollar assets; until core inflation cooperates, easing expectations will stay vulnerable to repricing.`,
            `United States: Fiscal trajectory and term premium occasionally interrupt the pure rates growth story; duration hedges and quality cash flows still anchor institutional lists.`,
            `United States: Housing and regional bank data remain early indicators when the labour market is late cycle; small cap relative performance often turns before the headline index.`
        ];
        const intlDefault = [
            `Europe: Rates and energy jointly drive the earnings revision cycle; peripheral risk can flare when core inflation proves sticky. Japan: policy mix still favours nominal growth. Asia: China policy and trade remain the main EM swing factor.`,
            `Europe: Banks and insurers sit at the intersection of rates and credit spreads. Japan: repatriation flows can move the yen quickly. Asia: India and parts of ASEAN offer a different demand story than China exports alone.`,
            `Europe: Industrial and defence spending are structural themes, not only cyclical trades. Japan: cross holdings and buybacks still support per share metrics. Asia: supply chain relocation supports selective EM manufacturing.`,
            `Europe: Fiscal rules and national politics still create country dispersion inside the euro area. Japan: tourism and services matter for domestic demand. Asia: commodity importers versus exporters diverge when oil spikes.`
        ];
        const altDefault = [
            `Commodities: Oil and gold both respond to real rates and risk, but with different lags; positioning often overshoots before physical balances clear.`,
            `Commodities: Agricultural and energy shocks feed headline CPI faster than core; central banks treat them as volatile but politically salient.`,
            `Commodities: Base metals track China activity; precious metals track financial conditions. Credit: IG versus HY is partly a growth confidence split.`,
            `Commodities: Inventory data and seasonal demand still matter after the headline geopolitical bid fades. Credit: spreads can tighten on liquidity before fundamentals improve.`
        ];
        const techDefault = [
            `Cross asset: treat this section as narrative context; numbers live in the performance table. Dispersion across factors and regions is the baseline assumption, not a single risk on bet.`,
            `Cross asset: when rates and commodities move together, balanced funds need explicit risk budgets; static policy weights mislead.`,
            `Cross asset: liquidity and volatility are often more binding than valuation ratios in hand offs between regimes.`,
            `Cross asset: hedges should be chosen for correlation stability, not only for long run expected return.`
        ];

        const usApr = [
            `United States: Large caps rose modestly on the week (S&P 500 +1.1%, Nasdaq 100 +1.5% on proxy ETFs) but 1M returns remain negative, consistent with a Fed on hold and oil‑driven inflation worries. Investors are favoring pricing power and balance‑sheet quality over fragile growth as long yields stay data‑sensitive.`,
            `United States: Policy is parked near 3.50%–3.75% with officials stressing patience if headline CPI reaccelerates on energy. That keeps megacap tech and AI infrastructure narratives in tension with duration‑sensitive software and speculative sleeves.`,
            `United States: Credit and regional banks still track bill yields and liquidity; when the front end is rich, small caps chop with every macro headline despite a positive weekly tape for the headline indices.`,
            `United States: Earnings breadth remains the swing factor: a narrow week‑ahead bounce does not resolve whether non‑AI cyclicals can share the next leg higher.`
        ];
        const intlApr = [
            `Europe and UK: STOXX Europe 50 was slightly negative on the week while the oil shock keeps energy and defense narratives in focus; peripheral spreads have been orderly but headline CPI could re‑ignite ECB caution.`,
            `Japan: Nikkei proxy gained about +2.2% on the week, outperforming most of Asia as domestic flows and governance stories offset some yen volatility.`,
            `Asia and China: Hang Seng (−1.2%) and CSI 300 (−0.8%) lagged, illustrating how energy importers and trade‑sensitive markets diverge when Gulf risk spikes.`,
            `Emerging markets: Country selection dominates—commodity exporters behave differently from importers when Brent and freight move sharply.`
        ];
        const altApr = [
            `Commodities: Gold rose ~+4.3% on the week as the classic geopolitical and real‑rate hedge; oil’s prompt backwardation flags physical tightness even when politicians float de‑escalation.`,
            `Commodities: Brent’s monthly context includes one of the largest geopolitical repricings in years; downstream refined products and shipping can move before spot crude mean‑reverts.`,
            `Commodities: Agricultural and fertilizer inputs often follow energy with a lag; watch headline CPI components beyond energy alone.`,
            `Commodities: LNG and tanker routes remain a second‑order stress channel if Gulf transit stays contested.`
        ];
        const techApr = [
            `Cross asset: the performance table shows leadership in gold and Japan versus softness in Hong Kong, China proxies, and bitcoin—a barbell between hedges and selective risk, not uniform risk‑on.`,
            `Cross asset: when oil and Fed expectations move together against growth, correlations break; static 60/40 assumptions understate tail risk.`,
            `Cross asset: liquidity hides in money‑market sleeves while commodities reprice; watch funding markets if volatility clusters.`,
            `Cross asset: diversify hedges—gold, short duration, and quality cash flows respond differently to the same headline.`
        ];

        let us;
        let intl;
        let alt;
        let tech;

        if (isEarlyApr2026) {
            us = usApr[rot];
            intl = intlApr[rot];
            alt = altApr[rot];
            tech = techApr[rot];
        } else if (isLateMar2026) {
            us = usLate[rot];
            intl = intlLate[rot];
            alt = altLate[rot];
            tech = techLate[rot];
        } else {
            us = usDefault[rot];
            intl = intlDefault[rot];
            alt = altDefault[rot];
            tech = techDefault[rot];
        }

        return {
            us: this.normalizePdfHyphens(us),
            intl: this.normalizePdfHyphens(intl),
            alt: this.normalizePdfHyphens(alt),
            tech: this.normalizePdfHyphens(tech)
        };
    }

    /** Default MARKET OUTLOOK subsections when PDF does not inject dynamic outlook text */
    getDefaultMarketOutlookSections(reportDateKey) {
        const apr52026 = {
            nearTerm:
                'The next three to six months are dominated by Gulf logistics, oil curve shape, and whether headline inflation forces central banks to stay restrictive. U.S. equities may chop higher on select days, but 1M drawdowns and narrow leadership argue for quality bias; Japan can outperform within equities while Hong Kong and mainland China proxies lag under energy and trade stress.',
            mediumTerm:
                'If physical oil tightness eases or spare capacity is confirmed, markets can re‑anchor Fed easing expectations; until then, institutional base cases embed fewer 2026 cuts and more emphasis on earnings durability, not multiple expansion. AI infrastructure spend remains a structural bid underneath cyclical volatility.',
            longTerm:
                'Energy security, friend‑shoring, and AI‑linked power and semiconductors remain multi‑year themes. Investors who blend regional diversification, explicit inflation hedges, and disciplined duration are better placed for repeated geopolitical shocks than static passive weights.'
        };
        const mar2026 = {
            nearTerm:
                'Geopolitical risk and energy prices are feeding into headline inflation expectations, keeping major central banks cautious. U.S. equities are working through a softer month on the surface while AI linked hardware and capex narratives still absorb a large share of incremental flows; regional performance (Europe vs Japan vs China) is unusually dispersed.',
            mediumTerm:
                'If inflation grinds toward target without a hard landing, easing can arrive in measured steps, many institutional base cases still embed only a limited number of Fed cuts in 2026. The debate shifts from “how many cuts” to earnings quality, balance sheet durability, and whether AI revenues scale into the capex wave.',
            longTerm:
                'AI infrastructure, supply chain resilience, and regional diversification remain strategic anchors as investors manage single factor U.S. megacap concentration. Trade and security shocks are likely recurring features of the regime, favouring flexible allocation and explicit risk controls.'
        };
        if (reportDateKey === '2026-04-05') {
            return {
                nearTerm: this.normalizePdfHyphens(apr52026.nearTerm),
                mediumTerm: this.normalizePdfHyphens(apr52026.mediumTerm),
                longTerm: this.normalizePdfHyphens(apr52026.longTerm)
            };
        }
        if (reportDateKey === '2026-03-28' || reportDateKey === '2026-03-29') {
            return {
                nearTerm: this.normalizePdfHyphens(mar2026.nearTerm),
                mediumTerm: this.normalizePdfHyphens(mar2026.mediumTerm),
                longTerm: this.normalizePdfHyphens(mar2026.longTerm)
            };
        }
        return {
            nearTerm: this.normalizePdfHyphens(
                'Risk appetite is tentative as investors weigh central bank guidance and incoming macro data. Equity leadership is narrow, with semiconductors and AI infrastructure outperforming while long duration software underperforms; cross asset signals remain mixed.'
            ),
            mediumTerm: this.normalizePdfHyphens(
                'The path for rates depends on whether inflation stays sticky while labour markets cool without a sharp slowdown. If policy stays restrictive, quality cyclicals and pricing power franchises should fare better than fragile growth; clearer disinflation would broaden equity leadership.'
            ),
            longTerm: this.normalizePdfHyphens(
                'AI adoption and supply chain rewiring remain durable multi year themes, but winners and laggards will be repriced unevenly. A balanced posture that favours AI infrastructure, quality balance sheets, and selective international exposure should help navigate regime volatility.'
            )
        };
    }

    /**
     * Navy/gold palette sampled from reference weekly intelligence PDF (top-of-page pixels).
     * Much darker than the prior mid-navy (#1a365d) — matches the reference “ink blue” look.
     */
    static getPdfNavyPalette() {
        return {
            deep: '#081828',
            mid: '#102038',
            stroke: '#081020',
            gold: '#c8a048',
        };
    }

    /**
     * Optional per-issue overrides for the PDF performance table (1W / 1M / 6M only).
     * Keys must match `marketData[].name`. 1Y and 52-week distance stay from live data.
     */
    static getWeeklyPerfTableOverrides(isoDate) {
        const byDate = {
            '2026-04-05': {
                'Gold (USD/oz)': { oneWeekPerf: 4.3, oneMonthPerf: -8.5, sixMonthPerf: 38.2 },
                'Nikkei 225 (Japan)': { oneWeekPerf: 2.2, oneMonthPerf: -4.8, sixMonthPerf: 21.4 },
                'Nasdaq 100': { oneWeekPerf: 1.5, oneMonthPerf: -5.1, sixMonthPerf: 9.2 },
                'S&P 500': { oneWeekPerf: 1.1, oneMonthPerf: -6.2, sixMonthPerf: 10.5 },
                'CSI 300 (China)': { oneWeekPerf: -0.8, oneMonthPerf: -6.1, sixMonthPerf: -4.3 },
                'Hang Seng Index (Hong Kong)': { oneWeekPerf: -1.2, oneMonthPerf: -5.4, sixMonthPerf: 2.8 },
                'Bitcoin (BTC-USD)': { oneWeekPerf: -1.0, oneMonthPerf: 2.1, sixMonthPerf: -38.8 },
                'STOXX Europe 50': { oneWeekPerf: -0.5, oneMonthPerf: -3.2, sixMonthPerf: 4.1 },
                'iShares IG Corp Bond (LQD)': { oneWeekPerf: 0.4, oneMonthPerf: -0.6, sixMonthPerf: 3.3 },
            },
        };
        return byDate[isoDate] || null;
    }

    drawHybridIntelligenceHeader(doc, brandColors) {
        const n = NewsletterGenerator.getPdfNavyPalette();
        const accentGold = n.gold;
        const bandNavyTop = n.deep;
        const bandNavyPanel = n.mid;
        const headerTop = 46;
        const bandHeight = 52;
        const bandWidth = 504;
        const leftX = 48;
        doc.rect(leftX, headerTop, bandWidth, bandHeight).fillColor(bandNavyTop).fill();
        doc.fillColor('#ffffff')
            .fontSize(9)
            .font('Helvetica-Bold')
            .text('AVANTAS RESEARCH · WEEKLY MARKET INTELLIGENCE', leftX, headerTop + 11, {
                width: bandWidth,
                align: 'center',
                characterSpacing: 0.55
            });
        doc.font('Helvetica')
            .fontSize(7.5)
            .fillColor('#cbd5e1')
            .text('GLOBAL MARKETS & ASSET ALLOCATION', leftX, headerTop + 29, {
                width: bandWidth,
                align: 'center',
                characterSpacing: 0.35
            });

        const panelTop = headerTop + bandHeight;
        const panelPad = 14;
        const titleBlockH = 30 + 18 + 36;
        doc.rect(leftX, panelTop, bandWidth, titleBlockH).fillColor(bandNavyPanel).fill();

        let y = panelTop + panelPad;
        doc.fillColor('#ffffff')
           .fontSize(22)
           .font('Helvetica-Bold')
           .text('Weekly Market Report', leftX + 12, y, { width: bandWidth - 24, align: 'left' });
        y += 30;
        doc.fillColor('#e2e8f0')
           .fontSize(12)
           .font('Helvetica')
           .text(this.getWeekDateRangeLabel(), leftX + 12, y, { width: bandWidth - 24, characterSpacing: 0.12 });
        y += 20;
        doc.fillColor('#cbd5e1')
           .fontSize(8.5)
           .font('Helvetica-Oblique')
           .text('For educational and informational purposes only. Not financial advice.', leftX + 12, y, { width: bandWidth - 24, lineGap: 3 });
        y = panelTop + titleBlockH + 2;
        doc.strokeColor(accentGold).lineWidth(1.5).moveTo(leftX, y).lineTo(leftX + bandWidth, y).stroke();
        return y + 1;
    }

    /** TOP CATALYSTS block (numbered list, Market Impact, Further Reading). */
    drawTopCatalystsSection(doc, yStart, brandColors, catalysts, pdfText) {
        const n = NewsletterGenerator.getPdfNavyPalette();
        const accentGold = n.gold;
        const navyDeep = n.deep;
        const padX = 58;
        const leftX = 48;
        const cx = 50;
        const bodyW = 458;
        const cardW = 504;
        const pageH = doc.page.height;
        let y = yStart + 8;

        doc.fontSize(13).font('Helvetica-Bold');
        const tcSubLabel = 'TOP CATALYSTS';
        const tcHeadH = doc.heightOfString(tcSubLabel, { width: bodyW, characterSpacing: 0.3 }) + 16;

        let firstCatalystEstH = 0;
        if (catalysts && catalysts.length > 0) {
            const c0 = catalysts[0];
            const t0 = this.normalizePdfHyphens(c0.title);
            const d0 = this.normalizePdfHyphens(c0.description);
            const m0 = this.normalizePdfHyphens(c0.marketImpact);
            const titleText0 = `1. ${t0}`;
            const estTitle = doc.heightOfString(titleText0, { width: 500, lineGap: 2 });
            const estDesc = doc.heightOfString(d0, { width: 500, lineGap: 3, align: 'justify' });
            const estImpact = doc.heightOfString(m0, { width: 500, lineGap: 2, align: 'justify' });
            firstCatalystEstH = estTitle + 15 + estDesc + 15 + 15 + estImpact + 20;
            if (c0.links && c0.links.length > 0) {
                firstCatalystEstH += 14 + Math.min(c0.links.length, 3) * 12 + 10;
            }
        }

        if (y + tcHeadH + 4 + firstCatalystEstH > pageH - 50) {
            doc.addPage();
            y = 50;
        }

        doc.rect(leftX, y, cardW, tcHeadH).fillColor(navyDeep).fill();
        doc.rect(leftX, y, 5, tcHeadH).fillColor(accentGold).fill();
        doc.fillColor('#ffffff')
           .fontSize(13)
           .font('Helvetica-Bold')
           .text(tcSubLabel, padX, y + 8, { width: bodyW - 16, characterSpacing: 0.3 });
        y += tcHeadH + 4;

        (catalysts || []).forEach((catalyst, index) => {
            const catalystTitleClean = this.normalizePdfHyphens(catalyst.title);
            const descClean = this.normalizePdfHyphens(catalyst.description);
            const impactClean = this.normalizePdfHyphens(catalyst.marketImpact);
            const titleText = `${index + 1}. ${catalystTitleClean}`;
            const estimatedTitleHeight = doc.heightOfString(titleText, { width: 500, lineGap: 2 });
            const estimatedDescHeight = doc.heightOfString(descClean, { width: 500, lineGap: 3, align: 'justify' });
            const estimatedImpactHeight = doc.heightOfString(impactClean, { width: 500, lineGap: 2, align: 'justify' });
            const estimatedTotalHeight = estimatedTitleHeight + 15 + estimatedDescHeight + 15 + 15 + estimatedImpactHeight + 20;

            if (index < 2) {
                if (y + estimatedTotalHeight > doc.page.height - 50) {
                    doc.addPage();
                    y = 50;
                }
            } else if (y + estimatedTotalHeight > doc.page.height - 50) {
                doc.addPage();
                y = 50;
            }

            doc.fillColor(pdfText)
               .fontSize(12)
               .font('Helvetica-Bold')
               .text(titleText, cx, y, { width: 500, lineGap: 2 });

            const titleHeight = doc.heightOfString(titleText, { width: 500, lineGap: 2 });
            y += titleHeight + 15;

            doc.fillColor(pdfText)
               .fontSize(10)
               .font('Helvetica')
               .text(descClean, cx, y, { width: 500, lineGap: 3, align: 'justify' });

            const textHeight = doc.heightOfString(descClean, { width: 500, lineGap: 3, align: 'justify' });
            y += textHeight + 15;

            doc.fillColor(brandColors.secondary)
               .fontSize(9)
               .font('Helvetica-Bold')
               .text('Market Impact:', cx, y);
            y += 15;

            doc.fillColor(pdfText)
               .fontSize(9)
               .font('Helvetica')
               .text(impactClean, cx, y, { width: 500, lineGap: 2, align: 'justify' });

            const impactHeight = doc.heightOfString(impactClean, { width: 500, lineGap: 2, align: 'justify' });
            y += impactHeight + 12;

            if (catalyst.links && catalyst.links.length > 0) {
                doc.fillColor(brandColors.secondary)
                   .fontSize(9)
                   .font('Helvetica-Bold')
                   .text('Further Reading:', cx, y);
                y += 14;

                doc.fillColor(pdfText)
                   .fontSize(8)
                   .font('Helvetica');

                catalyst.links.slice(0, 3).forEach((link) => {
                    const label = link.label || link.url;
                    doc.fillColor(pdfText)
                       .text(`• ${label}`, cx, y, { width: 500, link: link.url, underline: true });
                    y += 12;
                });
            }

            y += 10;
        });

        return y;
    }

    /** BY REGION cards under MARKET THEMES (no catalysts). */
    drawMarketThemesSection(doc, yStart, brandColors, marketData, catalysts, reportDateKey, pdfText) {
        const paras = this.buildRegionalSpotlightParagraphs(marketData, catalysts, reportDateKey);
        const n = NewsletterGenerator.getPdfNavyPalette();
        const accentGold = n.gold;
        const navyBand = n.mid;
        const navyDeep = n.deep;
        const cardStroke = n.stroke;
        const bodyW = 458;
        const padX = 58;
        const leftX = 48;
        const cardW = 504;
        let bodyLineGap = 5;
        const headerPad = 10;
        const bottomMargin = 48;
        const pageH = doc.page.height;
        let bodyFontSize = 10.5;

        const sectionTitle = 'MARKET THEMES';
        const blocks = [
            { title: 'US economy & markets', body: paras.us },
            { title: 'Europe & Asia', body: paras.intl },
            { title: 'Commodities & credit', body: paras.alt },
            { title: 'Cross asset read', body: paras.tech }
        ];

        doc.fontSize(14).font('Helvetica-Bold');
        const mainTitleH = doc.heightOfString(sectionTitle, { width: bodyW, lineGap: 2, characterSpacing: 0.35 });
        const sectionBarH = mainTitleH + 22;
        doc.fontSize(11).font('Helvetica-Bold');
        const byRegionLabel = 'BY REGION';
        const byRegionBarH = doc.heightOfString(byRegionLabel, { width: bodyW - 16 }) + 16;

        const measureRegionalHeight = (gap, bfs) => {
            let h = sectionBarH + byRegionBarH;
            blocks.forEach((block) => {
                doc.fontSize(11.5).font('Helvetica-Bold');
                const titleH = doc.heightOfString(block.title, { width: bodyW - 24 });
                doc.fontSize(bfs).font('Helvetica');
                const bodyH = doc.heightOfString(block.body, { width: bodyW - 24, lineGap: gap, align: 'justify' });
                const headerH = headerPad + titleH + headerPad;
                h += headerH + bodyH + 16 + 2;
            });
            return h;
        };

        let sectionTotalH = measureRegionalHeight(bodyLineGap, bodyFontSize);
        const maxH = pageH - bottomMargin - 50;
        if (sectionTotalH > maxH) {
            bodyLineGap = 4;
            bodyFontSize = 10;
            sectionTotalH = measureRegionalHeight(bodyLineGap, bodyFontSize);
        }

        let y = yStart;
        // Keep regional subsection (title + by region + four cards) on one page when possible.
        if (y + sectionTotalH > pageH - bottomMargin) {
            doc.addPage();
            y = 50;
        } else if (y > pageH - sectionTotalH - bottomMargin) {
            doc.addPage();
            y = 50;
        }

        doc.rect(leftX, y, cardW, sectionBarH).fillColor(navyDeep).fill();
        doc.rect(leftX, y, 5, sectionBarH).fillColor(accentGold).fill();
        doc.fillColor('#ffffff')
           .fontSize(14)
           .font('Helvetica-Bold')
           .text(sectionTitle, padX, y + 11, { width: bodyW, lineGap: 2, characterSpacing: 0.35 });
        y += sectionBarH;

        doc.rect(leftX, y, cardW, byRegionBarH).fillColor(navyDeep).fill();
        doc.rect(leftX, y, 4, byRegionBarH).fillColor(accentGold).fill();
        doc.fillColor('#cbd5e1')
           .fontSize(11)
           .font('Helvetica-Bold')
           .text(byRegionLabel, padX, y + 8, { width: bodyW - 16, characterSpacing: 0.4 });
        y += byRegionBarH;

        blocks.forEach((block) => {
            const titleLine = block.title;
            doc.fontSize(11.5).font('Helvetica-Bold');
            const titleH = doc.heightOfString(titleLine, { width: bodyW - 24 });
            doc.fontSize(bodyFontSize).font('Helvetica');
            const bodyH = doc.heightOfString(block.body, { width: bodyW - 24, lineGap: bodyLineGap, align: 'justify' });
            const headerH = headerPad + titleH + headerPad;
            const cardH = headerH + bodyH + 16;
            doc.rect(leftX, y, cardW, cardH).fillColor(navyBand).fill();
            doc.rect(leftX, y, cardW, headerH).fillColor(navyDeep).fill();
            doc.rect(leftX, y, 4, cardH).fillColor(accentGold).fill();
            doc.strokeColor(cardStroke).lineWidth(0.5);
            doc.rect(leftX, y, cardW, cardH).stroke();
            doc.fillColor('#f8fafc')
                .fontSize(11.5)
                .font('Helvetica-Bold')
                .text(titleLine, padX, y + headerPad, { width: bodyW - 16 });
            doc.fillColor('#e2e8f0')
                .fontSize(bodyFontSize)
                .font('Helvetica')
                .text(block.body, padX, y + headerH + 10, {
                    width: bodyW - 16,
                    lineGap: bodyLineGap,
                    align: 'justify'
                });
            y += cardH + 2;
        });

        return y;
    }

    /**
     * End-of-report sector snapshot: US (SPDR), Europe (STOXX 600), Asia (MSCI AC Asia Pacific).
     * Continues after prior content when there is room; otherwise starts on a new page.
     * Static figures — refresh periodically from index / ETF providers.
     */
    drawSectorPerformanceAppendix(doc, _yStart, brandColors, pdfText, pdfTextMuted, pdfNavy, reportDateKey = '') {
        const leftX = 48;
        const cardW = 504;
        const rowH = 18;
        const headerRowH = 19;
        const navyDeep = pdfNavy.deep;
        const navyMid = pdfNavy.mid;
        const stroke = pdfNavy.stroke;
        const gold = pdfNavy.gold;
        const pageH = doc.page.height;
        const bottomMargin = 56;
        const minForSectorBanner = 52;
        const minForUsTable = 320;
        let y =
            _yStart != null && Number.isFinite(_yStart) ? _yStart + 14 : 50;
        if (y < 50) {
            y = 50;
        }
        if (y + minForSectorBanner + minForUsTable > pageH - bottomMargin) {
            doc.addPage();
            y = 50;
        }

        const ensureSpace = (need) => {
            if (y + need > pageH - bottomMargin) {
                doc.addPage();
                y = 50;
            }
        };

        const pctFill = (s) => {
            const n = parseFloat(String(s).replace(/[^0-9.-]/g, ''));
            if (!Number.isFinite(n)) return pdfTextMuted;
            return n >= 0 ? brandColors.success : brandColors.danger;
        };

        const fmtPct = (s) => this.formatPctOneDecimal(s);

        /** Vertical space after each table’s footnote, before the next subsection */
        const gapAfterSectorTable = 32;

        const mainTitle = 'SECTOR PERFORMANCE';
        doc.fontSize(18).font('Helvetica-Bold');
        const mainBarH = doc.heightOfString(mainTitle, { width: 500, characterSpacing: 0.35 }) + 18;
        ensureSpace(mainBarH + 24);
        doc.rect(leftX, y, cardW, mainBarH).fillColor(navyDeep).fill();
        doc.rect(leftX, y, 5, mainBarH).fillColor(gold).fill();
        doc.fillColor('#ffffff')
           .fontSize(18)
           .font('Helvetica-Bold')
           .text(mainTitle, 60, y + 9, { width: 500, lineGap: 2, characterSpacing: 0.35 });
        y += mainBarH + 12;

        const drawSubTitle = (t) => {
            doc.fontSize(11).font('Helvetica-Bold');
            const h = doc.heightOfString(t, { width: 480 }) + 10;
            ensureSpace(h + 8);
            doc.fillColor('#cbd5e1')
               .fontSize(11)
               .font('Helvetica-Bold')
               .text(t, 52, y, { width: 480, characterSpacing: 0.2 });
            y += h;
        };

        /** Short narrative under each regional heading: macro / sector drivers (plain body, not italic). */
        const drawDriversBlurb = (t) => {
            if (!t || !String(t).trim()) return;
            const body = this.normalizePdfHyphens(String(t).trim());
            doc.fontSize(8).font('Helvetica');
            const ih = doc.heightOfString(body, { width: 480, lineGap: 3, align: 'justify' });
            ensureSpace(ih + 10);
            doc.fillColor('#cbd5e1')
               .fontSize(8)
               .font('Helvetica')
               .text(body, 52, y, { width: 480, lineGap: 3, align: 'justify' });
            y += ih + 10;
        };

        const pctSortKey = (s) => {
            const n = parseFloat(String(s).replace(/[^0-9.-]/g, ''));
            return Number.isFinite(n) ? n : -Infinity;
        };

        const drawUsTable = (title, driversText, rows, sourceLine) => {
            drawSubTitle(title);
            drawDriversBlurb(driversText);
            const totalH = headerRowH + rows.length * rowH;
            ensureSpace(totalH + 36);
            doc.rect(leftX, y, cardW, totalH + 2).fillColor(navyDeep).fill().strokeColor(stroke).lineWidth(0.5).stroke();
            doc.rect(leftX, y, cardW, headerRowH).fillColor(brandColors.primary).fill();
            doc.fillColor('#f8fafc')
               .fontSize(7.5)
               .font('Helvetica-Bold')
               .text('Sector', 54, y + 5)
               .text('Ticker', 168, y + 5)
               .text('1-Month', 228, y + 5)
               .text('6-Month', 308, y + 5)
               .text('1-Year', 398, y + 5);
            y += headerRowH;
            rows.forEach((r, i) => {
                const bg = i % 2 === 0 ? navyMid : navyDeep;
                doc.rect(leftX, y, cardW, rowH).fillColor(bg).fill();
                doc.fillColor('#e2e8f0').fontSize(7.5).font('Helvetica').text(r[0], 54, y + 4, { width: 110 });
                doc.fillColor('#cbd5e1').fontSize(7.5).font('Helvetica').text(r[1], 168, y + 4, { width: 52 });
                doc.fillColor(pctFill(r[2])).fontSize(7.5).font('Helvetica-Bold').text(fmtPct(r[2]), 228, y + 4, { width: 72 });
                doc.fillColor(pctFill(r[3])).fontSize(7.5).font('Helvetica-Bold').text(fmtPct(r[3]), 308, y + 4, { width: 72 });
                doc.fillColor(pctFill(r[4])).fontSize(7.5).font('Helvetica-Bold').text(fmtPct(r[4]), 398, y + 4, { width: 72 });
                y += rowH;
            });
            y += 4;
            doc.fillColor(pdfTextMuted).fontSize(6.5).font('Helvetica-Oblique').text(sourceLine, 52, y, { width: 480, align: 'justify' });
            y += doc.heightOfString(sourceLine, { width: 480 }) + gapAfterSectorTable;
        };

        const drawRegionTable4 = (title, driversText, rows, sourceLine) => {
            drawSubTitle(title);
            drawDriversBlurb(driversText);
            const totalH = headerRowH + rows.length * rowH;
            ensureSpace(totalH + 36);
            doc.rect(leftX, y, cardW, totalH + 2).fillColor(navyDeep).fill().strokeColor(stroke).lineWidth(0.5).stroke();
            doc.rect(leftX, y, cardW, headerRowH).fillColor(brandColors.primary).fill();
            doc.fillColor('#f8fafc')
               .fontSize(7.5)
               .font('Helvetica-Bold')
               .text('Sector', 54, y + 5)
               .text('1-Month', 228, y + 5)
               .text('6-Month*', 308, y + 5)
               .text('1-Year', 398, y + 5);
            y += headerRowH;
            rows.forEach((r, i) => {
                const bg = i % 2 === 0 ? navyMid : navyDeep;
                doc.rect(leftX, y, cardW, rowH).fillColor(bg).fill();
                doc.fillColor('#e2e8f0').fontSize(7.5).font('Helvetica').text(r[0], 54, y + 4, { width: 165 });
                doc.fillColor(pctFill(r[1])).fontSize(7.5).font('Helvetica-Bold').text(fmtPct(r[1]), 228, y + 4, { width: 72 });
                doc.fillColor(pctFill(r[2])).fontSize(7.5).font('Helvetica-Bold').text(fmtPct(r[2]), 308, y + 4, { width: 72 });
                doc.fillColor(pctFill(r[3])).fontSize(7.5).font('Helvetica-Bold').text(fmtPct(r[3]), 398, y + 4, { width: 72 });
                y += rowH;
            });
            y += 4;
            doc.fillColor(pdfTextMuted).fontSize(6.5).font('Helvetica-Oblique').text(sourceLine, 52, y, { width: 480, align: 'justify' });
            y += doc.heightOfString(sourceLine, { width: 480 }) + gapAfterSectorTable;
        };

        let usRowsRaw = [
            ['Technology', 'XLK', '-3.56%', '-6.37%', '+23.77%'],
            ['Financials', 'XLF', '-2.53%', '+5.20%', '+3.26%'],
            ['Energy', 'XLE', '+1.69%', '+18.40%', '+28.03%'],
            ['Health Care', 'XLV', '-1.70%', '-2.10%', '+2.47%'],
            ['Industrials', 'XLI', '-1.28%', '+4.15%', '+12.30%'],
            ['Real Estate', 'XLRE', '-0.18%', '-1.45%', '+0.36%'],
            ['Cons. Discretionary', 'XLY', '-2.89%', '-3.10%', '+10.50%'],
            ['Cons. Staples', 'XLP', '+0.79%', '+1.15%', '+4.20%'],
            ['Communication', 'XLC', '-1.90%', '+12.30%', '+23.08%'],
            ['Utilities', 'XLU', '+0.57%', '+8.90%', '+5.15%'],
            ['Materials', 'XLB', '-0.85%', '+3.20%', '+8.40%']
        ];
        let europeRowsRaw = [
            ['Technology', '-7.58%', '-1.20%', '+5.58%'],
            ['Banks', '-6.80%', '+11.45%', '+18.20%'],
            ['Energy', '+2.42%', '+4.10%', '+1.15%'],
            ['Healthcare', '-1.95%', '+2.30%', '+6.40%'],
            ['Industrials', '-2.10%', '+3.55%', '+8.90%'],
            ['Utilities', '+1.20%', '+5.40%', '+2.80%'],
            ['Materials', '-12.90%', '-8.15%', '-4.30%'],
            ['Cons. Staples', '-0.15%', '+1.80%', '+3.10%']
        ];
        let asiaRowsRaw = [
            ['Information Tech', '-4.20%', '+15.30%', '+38.40%'],
            ['Financials', '-1.15%', '+8.90%', '+14.60%'],
            ['Consumer Discretionary', '-3.80%', '+4.25%', '+21.10%'],
            ['Communication Services', '-2.40%', '+10.15%', '+25.30%'],
            ['Industrials', '-0.90%', '+7.40%', '+16.20%'],
            ['Energy', '+1.85%', '+12.60%', '+10.80%'],
            ['Materials', '-2.30%', '-1.40%', '+5.70%'],
            ['Real Estate', '-1.50%', '-3.20%', '-0.85%']
        ];

        let usDrivers =
            'Rows are ranked by one month total return (highest first). Energy leads on firm crude and geopolitical risk premium; utilities and staples draw defensive flows while policy rates stay volatile. Technology, communication services, and broad growth trade weak on duration and earnings expectations, and financials reflect tighter credit and spread noise.';
        let europeDrivers =
            'Ranked by one month return (highest first). Energy and banks outperform on commodity income and yield support; materials lag on industrial and China linked demand worries. Defensives such as utilities and staples help anchor the tape while technology and cyclicals show wide cross country dispersion.';
        let asiaDrivers =
            'Ranked by one month return (highest first). Energy and export oriented industrials benefit from commodity moves and regional manufacturing; information technology and communication services remain structural outperformers over longer horizons but face intermittent profit taking. Financials track credit and policy, while real estate and materials stay sensitive to property and China activity headlines.';

        let usTableTitle = 'United States (S&P 500 sector proxies, SPDR Sector ETFs)';
        let usSourceLine =
            'Source: SPDR ETF fact sheets / last closes; returns are indicative. Not all sectors listed.';
        let europeTableTitle = 'Europe (STOXX Europe 600 sectors)';
        let europeSourceLine =
            'Source: STOXX Europe 600 sector indices (indicative). *6-Month column per provider convention.';
        let asiaTableTitle = 'Asia Pacific (MSCI AC Asia Pacific sectors)';
        let asiaSourceLine =
            'Source: MSCI AC Asia Pacific sector indices (indicative). *6-Month column per provider convention.';

        if (reportDateKey === '2026-04-05') {
            usTableTitle += ' (as of 5 Apr 2026)';
            europeTableTitle += ' (as of 5 Apr 2026)';
            asiaTableTitle += ' (as of 5 Apr 2026)';
            // 1M / 6M from editorial snapshot; 1Y not in source — carry prior proxy 1Y from default table per ticker.
            usRowsRaw = [
                ['Energy', 'XLE', '+2.8%', '+24.4%', '+28.0%'],
                ['Cons. Staples', 'XLP', '+1.4%', '+5.2%', '+4.2%'],
                ['Utilities', 'XLU', '+1.1%', '+9.4%', '+5.2%'],
                ['Real Estate', 'XLRE', '+0.3%', '-0.8%', '+0.4%'],
                ['Materials', 'XLB', '-0.4%', '+6.2%', '+8.4%'],
                ['Industrials', 'XLI', '-1.1%', '+7.5%', '+12.3%'],
                ['Health Care', 'XLV', '-1.5%', '-1.2%', '+2.5%'],
                ['Communication', 'XLC', '-2.4%', '+10.8%', '+23.1%'],
                ['Financials', 'XLF', '-3.1%', '+2.8%', '+3.3%'],
                ['Cons. Discretionary', 'XLY', '-3.8%', '-2.1%', '+10.5%'],
                ['Technology', 'XLK', '-5.2%', '-4.4%', '+23.8%']
            ];
            europeRowsRaw = [
                ['Energy', '+13.5%', '+34.3%', '+63.5%'],
                ['Utilities', '+4.9%', '+15.2%', '+36.2%'],
                ['Banks', '+0.3%', '-4.5%', '+44.6%'],
                ['Healthcare', '-2.2%', '+0.2%', '+8.0%'],
                ['Materials', '-1.6%', '+14.1%', '+64.2%'],
                ['Technology', '-2.9%', '-5.0%', '+7.1%'],
                ['Industrials', '-4.0%', '-0.7%', '+19.9%'],
                ['Cons. Staples', '-5.2%', '-1.0%', '-7.0%']
            ];
            asiaRowsRaw = [
                ['Energy', '+1.9%', '+12.6%', '+10.8%'],
                ['Financials', '-1.1%', '+8.9%', '+14.6%'],
                ['Industrials', '-0.9%', '+7.4%', '+16.2%'],
                ['Real Estate', '-1.5%', '-3.2%', '-0.8%'],
                ['Materials', '-2.3%', '-1.4%', '+5.7%'],
                ['Communication Services', '-2.4%', '+10.2%', '+25.3%'],
                ['Consumer Discretionary', '-3.8%', '+4.3%', '+21.1%'],
                ['Information Tech', '-4.2%', '+15.3%', '+38.4%']
            ];
            usDrivers =
                'Rows ranked by one month return (highest first). Energy, staples, and utilities lead as crude and Gulf risk keep a bid in defensives; technology, discretionary, and financials lag on the month as duration and growth sentiment soften. Communication services still show a solid six month tape but joins cyclicals in near term profit taking.';
            europeDrivers =
                'Ranked by one month return (highest first). Energy and utilities dominate on commodity income and defensive positioning; staples trail as input costs and growth worries weigh. Banks are mildly positive on the month while technology and industrials lag; materials show strong six and twelve month performance despite a softer one month print.';
            asiaDrivers =
                'Ranked by one month return (highest first). Energy is the only positive one month sector; information technology leads over twelve months but is weakest over one month as regional tech takes a breather. Real estate is negative across horizons; financials and industrials sit in the middle as policy and trade headlines drive dispersion.';
            usSourceLine =
                'Source: editorial snapshot 5 Apr 2026 (SPDR sector proxies). 1M and 6M per supplied tables; 1Y column is prior proxy carry where not provided in source.';
        }

        const usRows = [...usRowsRaw].sort((a, b) => pctSortKey(b[2]) - pctSortKey(a[2]));
        const europeRows = [...europeRowsRaw].sort((a, b) => pctSortKey(b[1]) - pctSortKey(a[1]));
        const asiaRows = [...asiaRowsRaw].sort((a, b) => pctSortKey(b[1]) - pctSortKey(a[1]));

        drawUsTable(
            usTableTitle,
            usDrivers,
            usRows,
            usSourceLine
        );

        drawRegionTable4(
            europeTableTitle,
            europeDrivers,
            europeRows,
            europeSourceLine
        );

        // Asia on the same page when space allows (avoids an extra nearly empty sheet)
        const estAsiaBlock =
            44 +
            doc.heightOfString(asiaDrivers, { width: 480, lineGap: 3, align: 'justify' }) +
            10 +
            headerRowH +
            asiaRows.length * rowH +
            40 +
            28;
        ensureSpace(estAsiaBlock);

        drawRegionTable4(
            asiaTableTitle,
            asiaDrivers,
            asiaRows,
            asiaSourceLine
        );

        return y;
    }

    async createPDF(newsletterContent, marketData, news, catalystOverrides = null, perfTableOverrides = null) {
        // A4 default (taller than US Letter) — fewer page breaks, more comfortable for long reads
        const doc = new PDFDocument({ margin: 52, bufferPages: true });
        const dateStamp = new Date().toISOString().split('T')[0];
        const filename = `${dateStamp}.market-newsletter.pdf`;
        const filepath = path.join(__dirname, '..', 'newsletters', filename);
        
        // Ensure newsletters directory exists
        const newslettersDir = path.join(__dirname, '..', 'newsletters');
        if (!fs.existsSync(newslettersDir)) {
            fs.mkdirSync(newslettersDir, { recursive: true });
        }

        // Must wait for the write stream to finish — otherwise the PDF can be truncated (invalid/corrupt on open)
        const pdfWriteStream = fs.createWriteStream(filepath);
        const pdfWriteDone = new Promise((resolve, reject) => {
            pdfWriteStream.once('finish', resolve);
            pdfWriteStream.once('error', reject);
        });
        doc.pipe(pdfWriteStream);

        const pdfNavy = NewsletterGenerator.getPdfNavyPalette();
        // Full-bleed page fill so margins and gaps between blocks never show default white paper
        const fillPageBackground = () => {
            doc.save();
            doc.rect(0, 0, doc.page.width, doc.page.height).fillColor(pdfNavy.deep).fill();
            doc.restore();
        };
        fillPageBackground();
        doc.on('pageAdded', fillPageBackground);

        // AVANTAS Research Brand Colors (PDF: primary aligned to reference navy mid)
        const pdfText = '#e2e8f0';
        const pdfTextMuted = '#94a3b8';
        const brandColors = {
            primary: pdfNavy.mid,    // Dark blue (accent — matches reference sample)
            secondary: '#0066ff',    // Blue (logo underline)
            dark: '#1e293b',         // Body text when on light panels (legacy)
            gray: '#475569',         // Heading color
            lightGray: '#64748b',    // Muted
            success: '#15803d',      // Green for positive changes
            danger: '#b91c1c',       // Red for negative (slightly softer)
            background: pdfNavy.mid, // Panel fill on dark page (replaces light gray cards)
            pdfText,                 // Main body copy on navy page
            pdfTextMuted
        };

        // Catalysts once: reused for regional themes + TOP CATALYSTS (hybrid G7-style + existing pipeline)
        const catalysts = await this.generateCatalystAnalysis(marketData, news, catalystOverrides, dateStamp);

        let yPosition = this.drawHybridIntelligenceHeader(doc, brandColors);

        // OVERVIEW — one continuous navy block (no white gap between title strip and body)
        console.log('Generating executive summary...');
        let executiveSummary = await this.generateExecutiveSummary(marketData, news, dateStamp);
        const overviewMaxChars = dateStamp === '2026-04-05' ? 820 : 1050;
        if (executiveSummary && executiveSummary.length > overviewMaxChars) {
            executiveSummary = `${executiveSummary.slice(0, overviewMaxChars).trim().replace(/\s+\S*$/, '')}…`;
        }

        doc.fontSize(18).font('Helvetica-Bold');
        const overviewTitleH = doc.heightOfString('OVERVIEW', { width: 500, characterSpacing: 0.35 });
        const overviewBarH = overviewTitleH + 18;
        const overviewTextW = 472;
        const overviewFontSize = 9;
        const overviewLineGap = 3;
        doc.fontSize(overviewFontSize).font('Helvetica');
        executiveSummary = this.normalizePdfHyphens(executiveSummary);
        const summaryTextHeight = doc.heightOfString(executiveSummary, { 
            width: overviewTextW, 
            lineGap: overviewLineGap,
            align: 'justify'
        });
        const summaryBodyPad = 12;
        const summaryHeight = Math.max(52, summaryTextHeight + summaryBodyPad);
        const overviewTop = yPosition;
        const overviewTotalH = overviewBarH + summaryHeight;
        const overviewNavy = pdfNavy.mid;
        const overviewStrip = pdfNavy.deep;

        doc.rect(48, overviewTop, 504, overviewTotalH).fillColor(overviewNavy).fill();
        doc.rect(48, overviewTop, 504, overviewBarH).fillColor(overviewStrip).fill();
        doc.rect(48, overviewTop, 5, overviewTotalH).fillColor(pdfNavy.gold).fill();

        doc.fillColor('#ffffff')
           .fontSize(18)
           .font('Helvetica-Bold')
           .text('OVERVIEW', 60, overviewTop + 9, { width: 500, lineGap: 2, characterSpacing: 0.35 });
        const summaryTextY = overviewTop + overviewBarH + 10;
        doc.fillColor('#e2e8f0')
           .fontSize(overviewFontSize)
           .font('Helvetica')
           .text(executiveSummary, 60, summaryTextY, { width: overviewTextW, lineGap: overviewLineGap, align: 'justify' });
        
        yPosition = overviewTop + overviewTotalH + 28;

        // Performance table first (same methodology & figures as research.html — ranked by 1W)
        const researchPerfTableNames = new Set([
            'Bitcoin (BTC-USD)',
            'iShares IG Corp Bond (LQD)',
            'Hang Seng Index (Hong Kong)',
            'CSI 300 (China)',
            'Nasdaq 100',
            'S&P 500',
            'Nikkei 225 (Japan)',
            'STOXX Europe 50',
            'Gold (USD/oz)'
        ]);
        let perfTableRows = [...marketData].filter((d) => researchPerfTableNames.has(d.name));
        if (perfTableOverrides) {
            perfTableRows = perfTableRows.map((d) => {
                const o = perfTableOverrides[d.name];
                if (!o) {
                    return { ...d };
                }
                return {
                    ...d,
                    oneWeekPerf: o.oneWeekPerf !== undefined ? o.oneWeekPerf : d.oneWeekPerf,
                    oneMonthPerf: o.oneMonthPerf !== undefined ? o.oneMonthPerf : d.oneMonthPerf,
                    sixMonthPerf: o.sixMonthPerf !== undefined ? o.sixMonthPerf : d.sixMonthPerf,
                };
            });
        }
        const sortedMarketData = perfTableRows.sort((a, b) => {
            const aValue = Number.isFinite(a.oneWeekPerf) ? a.oneWeekPerf : -Infinity;
            const bValue = Number.isFinite(b.oneWeekPerf) ? b.oneWeekPerf : -Infinity;
            return bValue - aValue;
        });

        // Performance table: preflight full block height, move to a fresh page once if needed (no mid-table split).

        doc.fontSize(18).font('Helvetica-Bold');
        const perfTitleH = doc.heightOfString('PERFORMANCE TABLE', { width: 500, characterSpacing: 0.35 });
        const perfBarH = perfTitleH + 18;
        const headerRowH = 26;
        const rowH = dateStamp === '2026-04-05' ? 20 : 22;
        const perfNoteBase =
            dateStamp === '2026-04-05'
                ? 'Note: Ranked by 1W return; proxies match Research page (1W/1M/6M/1Y). Last column: distance from ~252-session high.'
                : 'Note: Rows ranked by one-week return (highest first); the 1W column is highlighted as the sort key. Same proxy ETFs and methodology as the Research page performance table (1W/1M/6M/1Y vs ~7/30/180/365 calendar days). Last column: last close vs highest daily high over the prior ~252 sessions (52-week rolling).';
        const asOfLine = NewsletterGenerator.computeMarketDataAsOfLabel(sortedMarketData);
        const perfNoteText = asOfLine ? `${perfNoteBase} ${asOfLine}` : perfNoteBase;
        doc.fontSize(7.5).font('Helvetica-Oblique');
        const perfNoteLineGap = 2;
        const noteRowH = Math.max(
            24,
            doc.heightOfString(perfNoteText, { width: 496, lineGap: perfNoteLineGap, align: 'justify' }) + 8
        );
        const tableHeight = headerRowH + 2 + sortedMarketData.length * rowH + 14 + noteRowH;
        const perfBlockTotalH = perfBarH + 2 + tableHeight;
        const perfBottomMargin = 58;
        if (yPosition + perfBlockTotalH > doc.page.height - perfBottomMargin) {
            doc.addPage();
            yPosition = 50;
        }

        doc.rect(48, yPosition, 504, perfBarH).fillColor(pdfNavy.deep).fill();
        doc.rect(48, yPosition, 5, perfBarH).fillColor(pdfNavy.gold).fill();
        doc.fillColor('#ffffff')
           .fontSize(18)
           .font('Helvetica-Bold')
           .text('PERFORMANCE TABLE', 60, yPosition + 9, { width: 500, lineGap: 2, characterSpacing: 0.35 });
        const perfTableHeadingHeight = perfBarH;

        yPosition += perfTableHeadingHeight + 2;

        doc.rect(48, yPosition - 2, 504, tableHeight)
           .fillColor(pdfNavy.deep)
           .fill()
           .strokeColor(pdfNavy.stroke)
           .lineWidth(0.5)
           .stroke();

        yPosition += 2;
        doc.rect(48, yPosition - 4, 504, headerRowH).fillColor(brandColors.primary).fill();

        const x1w = 172;
        const x1m = 228;
        const x6m = 284;
        const x1y = 340;
        const x52h = 398;

        /** Visual emphasis for the sort key column (1W): gold accent + warm tint */
        const oneWColX = 164;
        const oneWColW = 62;
        const oneWAccentW = 3;
        const drawOneWColumnBand = (top, height, headerBand) => {
            doc.save();
            doc.rect(oneWColX, top, oneWAccentW, height).fillColor(pdfNavy.gold).fill();
            doc.restore();
            doc.save();
            doc.fillOpacity(headerBand ? 0.28 : 0.14);
            doc.rect(oneWColX + oneWAccentW, top, oneWColW - oneWAccentW, height)
               .fillColor('#fbbf24')
               .fill();
            doc.restore();
        };

        drawOneWColumnBand(yPosition - 4, headerRowH, true);

        doc.fillColor('#f8fafc')
           .fontSize(7.5)
           .font('Helvetica-Bold')
           .text('Instrument', 52, yPosition + 2, { characterSpacing: 0.1 })
           .text('1M', x1m, yPosition + 2)
           .text('6M', x6m, yPosition + 2)
           .text('1Y', x1y, yPosition + 2);
        doc.fillColor('#fffbeb')
           .fontSize(9)
           .font('Helvetica-Bold')
           .text('1W', x1w, yPosition + 1, { characterSpacing: 0.6 });
        doc.fillColor('#f8fafc')
           .fontSize(6.75)
           .font('Helvetica-Bold')
           .text('Distance from\n52-Week High', x52h, yPosition, { width: 106, lineGap: 1 });

        yPosition += headerRowH + 2;

        const formatPerf = (value) => {
            if (value === null || value === undefined || !Number.isFinite(value)) {
                return { text: 'n/a', color: brandColors.lightGray };
            }
            return {
                text: `${value > 0 ? '+' : ''}${value.toFixed(1)}%`,
                color: value >= 0 ? brandColors.success : brandColors.danger
            };
        };

        const formatDist52WeekHigh = (value) => {
            if (value === null || value === undefined || !Number.isFinite(value)) {
                return { text: 'n/a', color: brandColors.lightGray };
            }
            const text = `${value > 0 ? '+' : ''}${value.toFixed(1)}%`;
            let color = '#e2e8f0';
            if (value >= -5) color = brandColors.success;
            else if (value >= -20) color = '#fbbf24';
            else color = brandColors.danger;
            return { text, color };
        };

        sortedMarketData.forEach((data, index) => {
            const bgColor = index % 2 === 0 ? pdfNavy.mid : pdfNavy.deep;

            doc.rect(48, yPosition - 3, 504, rowH)
               .fillColor(bgColor)
               .fill();

            drawOneWColumnBand(yPosition - 3, rowH, false);

            doc.fillColor('#e2e8f0')
               .fontSize(8)
               .font('Helvetica')
               .text(data.name, 52, yPosition, { width: 112 });

            const oneWeekPerf = formatPerf(data.oneWeekPerf);
            doc.fillColor(oneWeekPerf.color)
               .fontSize(10.5)
               .font('Helvetica-Bold')
               .text(oneWeekPerf.text, x1w, yPosition - 0.5);

            const oneMonthPerf = formatPerf(data.oneMonthPerf);
            doc.fillColor(oneMonthPerf.color)
               .fontSize(8)
               .font('Helvetica-Bold')
               .text(oneMonthPerf.text, x1m, yPosition);

            const sixMonthPerf = formatPerf(data.sixMonthPerf);
            doc.fillColor(sixMonthPerf.color)
               .fontSize(8)
               .font('Helvetica')
               .text(sixMonthPerf.text, x6m, yPosition);

            const oneYearPerf = formatPerf(data.oneYearPerf);
            doc.fillColor(oneYearPerf.color)
               .fontSize(8)
               .font('Helvetica')
               .text(oneYearPerf.text, x1y, yPosition);

            const dist52 = formatDist52WeekHigh(data.distanceFrom52WeekHighPct);
            doc.fillColor(dist52.color)
               .fontSize(8)
               .font('Helvetica-Bold')
               .text(dist52.text, x52h, yPosition, { width: 106, align: 'left' });

            yPosition += rowH;
        });

        doc.rect(48, yPosition, 504, noteRowH).fillColor(pdfNavy.deep).fill();
        doc.fillColor('#94a3b8')
           .fontSize(7.5)
           .font('Helvetica-Oblique')
           .text(perfNoteText, 52, yPosition + 5, { width: 496, lineGap: perfNoteLineGap, align: 'justify' });
        yPosition += noteRowH;

        yPosition += 6;

        // Charts always start on the next page after the performance table (stable layout; avoids split-table + chart pagination glitches)
        doc.addPage();
        yPosition = 50;

        yPosition += 8;
        doc.fontSize(18).font('Helvetica-Bold');

        const chartsSectionTitle = 'CHARTS OF THE WEEK';
        const chartHeadingHeight = doc.heightOfString(chartsSectionTitle, { width: 500 });

        doc.rect(45, yPosition - 3, 8, chartHeadingHeight + 6)
           .fillColor(brandColors.primary)
           .fill();

        doc.fillColor('#ffffff')
           .text(chartsSectionTitle, 60, yPosition, { width: 500, lineGap: 2 });

        yPosition += chartHeadingHeight + 22;

        const barChartHeight = 142;
        const lineChartHeight = 168;

        if (dateStamp === '2026-04-05') {
            // Chart of the week — Q1 asset classes, U.S. style boxes, S&P 500 sectors (figures per editorial snapshot)
            const acVals = [23.4, 2.7, 1.8, 0.9, -0.8, -1.0, -1.3, -1.8, -6.7];
            const acLabels = [
                'Commodity',
                'EM equity',
                'REITs',
                'Cash',
                'U.S. FI',
                'U.S. sm cap',
                'DM ex-US',
                'Glbl HY',
                'U.S. lg cap'
            ];
            yPosition += this.drawSignedVerticalBarChart(
                doc,
                50,
                yPosition,
                500,
                172,
                acVals,
                acLabels,
                '1Q26 asset class total returns (USD, %)',
                {
                    yMin: -10,
                    yMax: 25,
                    onDarkPage: true,
                    source: 'AVANTAS Research composite; indicative broad-market proxies.'
                }
            );

            const cotwBridge = this.normalizePdfHyphens(
                'The quarter shows commodities far ahead of broad equity sleeves, with U.S. large cap trailing global high yield and bonds only modestly negative—consistent with late-cycle repricing and an energy-heavy tape. Style boxes add granularity: large growth is the weak spot on both the week and year-to-date, while small cap value holds up better as rates and concentration risk bite.'
            );
            doc.fillColor(pdfText)
               .fontSize(8.5)
               .font('Helvetica')
               .text(cotwBridge, 50, yPosition, { width: 500, lineGap: 3, align: 'justify' });
            yPosition += doc.heightOfString(cotwBridge, { width: 500, lineGap: 3, align: 'justify' }) + 8;

            const style1W = [
                [-0.5, -2.1, -3.4],
                [0.5, -0.2, -2.4],
                [1.7, 0.5, -0.7]
            ];
            const styleYtd = [
                [0.3, -6.7, -12.7],
                [2.0, -0.6, -8.6],
                [3.2, -1.0, -4.9]
            ];
            yPosition += this.drawStyleBoxMatrices(
                doc,
                50,
                yPosition,
                500,
                'U.S. style returns (L / M / S × value / blend / growth)',
                style1W,
                styleYtd,
                {
                    onDarkPage: true,
                    source: 'Russell style indices; 1W and YTD through issue week, indicative.'
                }
            );

            if (yPosition + 220 > doc.page.height - 52) {
                doc.addPage();
                yPosition = 50;
            }

            const sectorRows = [
                ['Energy', 6.2, 41.0],
                ['Materials', 4.2, 7.3],
                ['Utilities', 2.9, 7.6],
                ['Staples', 1.3, 7.0],
                ['Real Est', -0.7, 0.7],
                ['Hlth Care', -1.0, -7.0],
                ['Indust.', -1.2, 3.0],
                ['Cons Disc', -1.9, -12.1],
                ['Financials', -2.1, -12.2],
                ['S&P 500', -2.1, -6.7],
                ['Technology', -3.4, -11.5],
                ['Comm Svc', -7.2, -11.2]
            ];
            yPosition += this.drawTwinVerticalSectorCharts(
                doc,
                50,
                yPosition,
                500,
                208,
                sectorRows,
                '1 week (%)',
                'YTD (%)',
                -8.5,
                7.5,
                -14,
                44,
                {
                    onDarkPage: true,
                    sectionTitle: 'S&P 500 sector returns',
                    source: 'S&P 500 GICS sector indices; indicative through issue week.'
                }
            );

            const cotwOutro = this.normalizePdfHyphens(
                'Energy and materials lead the week and year-to-date, communication services and growth-heavy sleeves lag the benchmark—mirroring the quarter’s commodity tilt and Gulf headline risk. Figures are indicative; use the main performance table for sleeve-level proxies.'
            );
            doc.fillColor(pdfText)
               .fontSize(8.5)
               .font('Helvetica')
               .text(cotwOutro, 50, yPosition, { width: 500, lineGap: 3, align: 'justify' });
            yPosition += doc.heightOfString(cotwOutro, { width: 500, lineGap: 3, align: 'justify' }) + 8;
        } else {
            // Brent: trailing 12 months from FRED DCOILBRENTEU (EIA daily spot, monthly averages) + area + 12m mean line
            const brentFred = await this.fetchFredBrentMonthlyTrailing12();
            const brentBundle = brentFred || this.getFallbackBrentMonthlyChartData();
            const brentUsd = brentBundle.values;
            const brentLabels = brentBundle.labels;
            const brentYMin = brentBundle.yMin;
            const brentYMax = brentBundle.yMax;
            const brentMean = brentBundle.trailingMean;
            let brentSource = brentBundle.usedFallback
                ? 'offline fallback series (connect to regenerate with live FRED DCOILBRENTEU)'
                : brentBundle.fredSource === 'api'
                    ? 'FRED API, series DCOILBRENTEU (U.S. EIA via Federal Reserve Bank of St. Louis); daily spot, averaged by calendar month'
                    : 'FRED DCOILBRENTEU (U.S. EIA via Federal Reserve Bank of St. Louis); daily spot from public CSV export, averaged by calendar month';
            if (!brentBundle.usedFallback && brentBundle.lastObservationDate) {
                const d = new Date(`${brentBundle.lastObservationDate}T12:00:00`);
                const spot = Number.isNaN(d.getTime())
                    ? brentBundle.lastObservationDate
                    : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
                if (!/\.\s*$/.test(brentSource)) brentSource += '.';
                brentSource += ` Last daily spot observation: ${spot}.`;
            }

            yPosition += this.drawLineChart(
                doc,
                50,
                yPosition,
                500,
                lineChartHeight,
                brentUsd,
                'Brent crude (USD/bbl): trailing 12 months, monthly average spot (geopolitical risk channel)',
                brentLabels,
                brentYMin,
                brentYMax,
                brentSource,
                {
                    onDarkPage: true,
                    fillArea: true,
                    referenceLine: {
                        value: brentMean,
                        label: `12m avg ${brentMean.toFixed(1)}`
                    }
                }
            ) + 6;

            const iranChartSummaryDefault = [
                'The chart uses official Brent spot from FRED (EIA series), not a hand drawn scenario: the dashed line is the trailing twelve month average, the shaded band highlights how far spot has moved versus that baseline when Middle East risk reprices oil. Insurance and freight costs for Gulf routes, and re rating of energy and shipping equities, tend to follow with a lag.',
                'Because a large share of seaborne oil and LNG transits the Gulf, even contained conflict can move spot markets quickly until OPEC+ spare capacity and inventory buffers are tested; diplomacy or de escalation can unwind part of the premium just as fast.',
                'Multi asset portfolios therefore treat this mainly as a volatility and inflation expectations shock: energy and related equities can outperform in risk off episodes tied to supply fears, while duration and growth heavy equity sleeves remain sensitive to any sustained move in long term yields if oil feeds headline CPI.'
            ].join(' ');
            const iranChartSummary = this.normalizePdfHyphens(iranChartSummaryDefault);

            doc.fillColor(pdfText)
               .fontSize(8.5)
               .font('Helvetica')
               .text(iranChartSummary, 50, yPosition, { width: 500, lineGap: 3, align: 'justify' });

            yPosition += doc.heightOfString(iranChartSummary, { width: 500, lineGap: 3, align: 'justify' }) + 10;

            const aiInfraSpendBn = [140, 235, 380, 605];
            const aiInfraLabels = ['2023', '2024', '2025', '2026E'];

            yPosition += this.drawBarChart(
                doc,
                50,
                yPosition,
                500,
                barChartHeight,
                aiInfraSpendBn,
                'Global AI infrastructure spend (USD bn, annual estimates)',
                aiInfraLabels,
                'IDC Worldwide AI Infrastructure Tracker; Gartner IT spending outlook; company & analyst commentary (composite)',
                { onDarkPage: true }
            ) + 6;

            const aiChartSummaryDefault = [
                'The bars summarise a structural step up in AI infrastructure investment: annual spend has climbed from roughly $140bn in 2023 toward a mid 600s run rate by 2026E, as hyperscalers expand datacentres, accelerators, and power and interconnect capacity.',
                'That trajectory keeps a large share of incremental IT dollars in physical build outs rather than pure software seats, which helps explain persistent leadership in semiconductors, capital equipment, and select utilities even when broad tech multiples compress.',
                'For allocators, the key question is whether demand for compute and networking can grow into this capex curve; if so, upstream suppliers retain pricing power, whereas downstream application software must prove faster revenue per dollar of customer spend to justify prior valuations.'
            ].join(' ');
            const aiChartSummary = this.normalizePdfHyphens(aiChartSummaryDefault);

            doc.fillColor(pdfText)
               .fontSize(8.5)
               .font('Helvetica')
               .text(aiChartSummary, 50, yPosition, { width: 500, lineGap: 3, align: 'justify' });

            yPosition += doc.heightOfString(aiChartSummary, { width: 500, lineGap: 3, align: 'justify' }) + 8;
        }

        doc.fillColor(pdfTextMuted)
           .fontSize(7.5)
           .font('Helvetica-Oblique')
           .text('Commentary: AVANTAS Research', 50, yPosition);

        yPosition += 18;

        // TOP CATALYSTS first, then MARKET THEMES (BY REGION cards) after charts
        yPosition = this.drawTopCatalystsSection(doc, yPosition, brandColors, catalysts, pdfText);
        yPosition = this.drawMarketThemesSection(doc, yPosition, brandColors, marketData, catalysts, dateStamp, pdfText);

        yPosition += 12;

        // Market Outlook Section (after themes & catalysts)
        // Standardized spacing: 30px between major sections
        yPosition += 30;
        
        // New page only if outlook blocks do not fit on the current page (avoid huge forced breaks)
        const outlookMinReserve = 340;
        if (yPosition + outlookMinReserve > doc.page.height - 52) {
            doc.addPage();
            yPosition = 50;
        }
        
        // Main section heading with professional styling (similar to research articles)
        doc.fontSize(16).font('Helvetica-Bold');
        
        const mainHeadingHeight = doc.heightOfString('MARKET OUTLOOK', { width: 500 });
        
        // Add blue accent bar (similar to research articles)
        doc.rect(45, yPosition - 3, 8, mainHeadingHeight + 6)
           .fillColor(brandColors.primary)
           .fill();
        
        doc.fillColor('#ffffff')
           .text('MARKET OUTLOOK', 60, yPosition, { width: 500, lineGap: 2 });
        
        // Increased spacing: 40px after section titles for better readability
        yPosition += mainHeadingHeight + 40;
        
        // Market outlook (near/medium/long) — date‑aware; aligned with Q1 2026 macro/geopolitical narrative
        const outlookSections = this.getDefaultMarketOutlookSections(dateStamp);
        
        // Helper function to render outlook subsection with improved styling
        const renderOutlookSubsection = (title, content, timeFrame) => {
            // Check if we need a new page
            const estimatedHeight = doc.heightOfString(content, { width: 480, lineGap: 5, align: 'justify' }) + 60;
            if (yPosition + estimatedHeight > doc.page.height - 100) {
                doc.addPage();
                yPosition = 50;
            }
            
            // Subsection heading with accent bar
            doc.fontSize(13).font('Helvetica-Bold');
            
            const subHeadingHeight = doc.heightOfString(title, { width: 500 });
            
            // Smaller accent bar for subsection
            doc.rect(45, yPosition - 2, 6, subHeadingHeight + 4)
               .fillColor(brandColors.secondary)
               .fill();
            
            doc.fillColor(pdfText)
               .text(title, 58, yPosition, { width: 500, lineGap: 2 });
            
            yPosition += subHeadingHeight + 18;
            
            // Add background box with better styling
            const contentHeight = doc.heightOfString(content, { width: 480, lineGap: 5, align: 'justify' }) + 25;
            doc.rect(45, yPosition - 8, 510, contentHeight)
               .fillColor(brandColors.background)
               .fill()
               .strokeColor(pdfNavy.stroke)
               .lineWidth(1.5)
               .stroke();
            
            yPosition += 3;
            
            // Content text with better formatting
            doc.fillColor(pdfText)
               .fontSize(10)
               .font('Helvetica')
               .text(content, 60, yPosition, { 
                   width: 480, 
                   lineGap: 5,
                   align: 'justify'
               });
            
            yPosition += contentHeight - 3 + 25; // Extra spacing between subsections
        };
        
        // Near term outlook (3 to 6 months)
        renderOutlookSubsection('Near term outlook (3 to 6 months):', outlookSections.nearTerm, 'near');
        
        // Medium term outlook (6 to 12 months)
        renderOutlookSubsection('Medium term outlook (6 to 12 months):', outlookSections.mediumTerm, 'medium');
        
        // Long term outlook (12+ months)
        renderOutlookSubsection('Long term outlook (12+ months):', outlookSections.longTerm, 'long');

        // Generate asset class impact data based on market performance
        let assetClassViews = this.generateAssetClassViews(marketData);
        const reportDateKey = dateStamp;
        if (reportDateKey === '2026-02-08') {
            assetClassViews = [
                {
                    asset: 'US Equities',
                    view: 0,
                    commentary: 'Neutral. Broad indexes were flat-to-modestly higher while leadership rotated toward semis and away from software, keeping market breadth selective.'
                },
                {
                    asset: 'International Equities',
                    view: 0,
                    commentary: 'Neutral. Japan and Europe posted modest gains, but Hong Kong lagged; positioning remains region‑selective.'
                },
                {
                    asset: 'Fixed Income',
                    view: 0,
                    commentary: 'Neutral. Rates remain range‑bound as investors await payrolls and CPI clarity, with carry still supportive.'
                },
                {
                    asset: 'Commodities',
                    view: 0,
                    commentary: 'Neutral. Gold pulled back after record highs and oil softened on de‑escalation hopes, keeping the complex range‑bound.'
                },
                {
                    asset: 'Cryptocurrency',
                    view: -1,
                    commentary: 'Underweight. Elevated volatility and liquidation pressure keep risk management front‑of‑mind.'
                }
            ];
        }
        if (reportDateKey === '2026-03-28' || reportDateKey === '2026-03-29') {
            assetClassViews = [
                {
                    asset: 'US Equities',
                    view: -1,
                    commentary: 'Cautious. Softer 1M returns and narrow megacap leadership argue for quality and factor diversification over passive beta; AI hardware can still outperform the broad index.'
                },
                {
                    asset: 'International Equities',
                    view: 0,
                    commentary: 'Neutral / selective. Europe faces energy and growth headwinds; Japan benefits from local catalysts; China and EM remain headline‑driven—country selection dominates.'
                },
                {
                    asset: 'Fixed Income',
                    view: 0,
                    commentary: 'Neutral. Front end stays reactive to inflation prints; IG carry is attractive only with disciplined duration as volatility can spill from risk assets.'
                },
                {
                    asset: 'Commodities',
                    view: 1,
                    commentary: 'Constructive tilt. Energy reprices geopolitical risk; gold remains a portfolio hedge after a strong year—watch oil‑driven inflation feedback into rates.'
                },
                {
                    asset: 'Cryptocurrency',
                    view: -1,
                    commentary: 'Underweight / tactical. High beta and regulatory overhang favour smaller sizing versus traditional risk assets.'
                }
            ];
        }
        if (reportDateKey === '2026-04-05') {
            assetClassViews = [
                {
                    asset: 'US Equities',
                    view: 0,
                    commentary: 'Neutral / selective. Weekly bounces in S&P and Nasdaq mask still‑negative 1M returns; favor quality, pricing power, and AI‑infra enablers over fragile growth while the Fed holds and oil threatens headline CPI.'
                },
                {
                    asset: 'International Equities',
                    view: 0,
                    commentary: 'Neutral / barbell. Japan leads within the week; Hong Kong and China proxies lag on energy and trade stress; Europe is mixed—country and sector selection beat passive regional beta.'
                },
                {
                    asset: 'Fixed Income',
                    view: 0,
                    commentary: 'Neutral / cautious duration. Policy is on hold near mid‑3%; oil‑driven inflation could delay cuts—IG carry works with explicit duration limits and liquidity buffers.'
                },
                {
                    asset: 'Commodities',
                    view: 1,
                    commentary: 'Constructive. Gold and energy act as the cleanest geopolitical hedge; watch backwardation and freight for signs physical tightness is easing.'
                },
                {
                    asset: 'Cryptocurrency',
                    view: -1,
                    commentary: 'Tactical / underweight sizing. Bitcoin softened on the week while gold led—treat crypto as high‑beta liquidity, not a substitute for commodity or rates hedges in this regime.'
                }
            ];
        }

        assetClassViews = assetClassViews.map((row) => ({
            ...row,
            commentary: this.normalizePdfHyphens(row.commentary)
        }));

        yPosition += 20;

        // Draw asset class impact table — preflight with measured height so source line cannot wrap alone to the next page
        const pdfBottomGuard = 52;
        const estImpactTableH = this.estimateAssetClassImpactTableHeight(doc, assetClassViews, 500);
        if (yPosition + estImpactTableH > doc.page.height - pdfBottomGuard) {
            doc.addPage();
            yPosition = 50;
        }

        yPosition += this.drawAssetClassImpactTable(doc, 50, yPosition, 500, estImpactTableH, assetClassViews, 'AVANTAS Research Analysis', {
            text: pdfText,
            textMuted: pdfTextMuted,
            stroke: pdfNavy.stroke,
            header: pdfNavy.mid
        });

        // Latest Research Articles Section (before Economic Calendar)
        yPosition += 30;

        const estArticlesHead = 50;
        const estPerArticleCard = 145;
        const estArticlesBlock = estArticlesHead + 3 * estPerArticleCard;
        if (yPosition + estArticlesBlock > doc.page.height - pdfBottomGuard) {
            doc.addPage();
            yPosition = 50;
        }
        
        // Section heading with accent bar (similar to Market Outlook)
        doc.fontSize(16).font('Helvetica-Bold');
        
        const articlesHeadingHeight = doc.heightOfString('LATEST AVANTAS RESEARCH ARTICLES', { width: 500 });
        
        // Add blue accent bar
        doc.rect(45, yPosition - 3, 8, articlesHeadingHeight + 6)
           .fillColor(brandColors.primary)
           .fill();
        
        doc.fillColor('#ffffff')
           .text('LATEST AVANTAS RESEARCH ARTICLES', 60, yPosition, { width: 500, lineGap: 2 });
        
        yPosition += articlesHeadingHeight + 40;
        
        // Get latest 3 articles
        const latestArticles = this.getLatestArticles();
        
        latestArticles.forEach((article, index) => {
            const articleTitleLine = this.normalizePdfHyphens(`${index + 1}. ${article.title}`);
            const recapClean = this.normalizePdfHyphens(article.recap);
            // Check if we need a new page
            const estimatedArticleHeight = 130;
            if (yPosition + estimatedArticleHeight > doc.page.height - 50) {
                doc.addPage();
                yPosition = 50;
            }
            
            // Calculate total height for this article
            doc.fontSize(12).font('Helvetica-Bold');
            const titleHeight = doc.heightOfString(articleTitleLine, { width: 480, lineGap: 2 });
            doc.fontSize(10).font('Helvetica');
            const recapHeight = doc.heightOfString(recapClean, { width: 480, lineGap: 4, align: 'justify' });
            const linkHeight = 15;
            const totalArticleHeight = titleHeight + 12 + recapHeight + 10 + linkHeight + 20;
            
            // Add background box for article
            doc.rect(45, yPosition - 8, 510, totalArticleHeight)
               .fillColor(brandColors.background)
               .fill()
               .strokeColor(pdfNavy.stroke)
               .lineWidth(1.5)
               .stroke();
            
            yPosition += 3;
            
            // Article number and title
            doc.fillColor('#ffffff')
               .fontSize(12)
               .font('Helvetica-Bold')
               .text(articleTitleLine, 60, yPosition, { width: 480, lineGap: 2 });
            
            yPosition += titleHeight + 12;
            
            // Article recap (1-2 sentences)
            doc.fillColor(pdfText)
               .fontSize(10)
               .font('Helvetica')
               .text(recapClean, 60, yPosition, { 
                   width: 480, 
                   lineGap: 4,
                   align: 'justify'
               });
            
            yPosition += recapHeight + 10;
            
            // Article link with better formatting and clickable link
            doc.fillColor(brandColors.secondary)
               .fontSize(9)
               .font('Helvetica')
               .text('Read article: ', 60, yPosition);
            
            // Get width of "Read article: " text
            doc.fontSize(9).font('Helvetica');
            const linkPrefixWidth = doc.widthOfString('Read article: ');
            
            // Calculate link text dimensions
            const linkText = article.link;
            const linkStartX = 60 + linkPrefixWidth;
            const linkMaxWidth = 480 - linkPrefixWidth;
            
            // Calculate actual text width (may wrap if too long)
            const linkTextHeight = doc.heightOfString(linkText, { width: linkMaxWidth });
            const linkTextWidth = Math.min(
                doc.widthOfString(linkText),
                linkMaxWidth
            );
            
            // Draw link text
            doc.fillColor(brandColors.secondary)
               .fontSize(9)
               .font('Helvetica')
               .text(linkText, linkStartX, yPosition, { 
                   width: linkMaxWidth
               });
            
            // Create clickable link area using doc.link() - this makes it clickable
            // The link area covers the entire text bounding box
            doc.link(linkStartX, yPosition - 2, linkTextWidth, linkTextHeight + 4, article.link);
            
            yPosition += linkHeight + 20; // Spacing between articles
        });
        
        // Standardized spacing: 30px between major sections
        yPosition += 30;
        
        // Check if we need a new page for economic calendar
        if (yPosition > doc.page.height - 300) {
            doc.addPage();
            yPosition = 50;
        }
        
        // Economic Calendar heading with accent bar
        doc.fontSize(18).font('Helvetica-Bold');
        
        const calendarHeadingHeight = doc.heightOfString('ECONOMIC CALENDAR', { width: 500 });
        
        // Add accent bar for section heading
        doc.rect(45, yPosition - 3, 8, calendarHeadingHeight + 6)
           .fillColor(brandColors.primary)
           .fill();
        
        doc.fillColor('#ffffff')
           .text('ECONOMIC CALENDAR', 60, yPosition, { width: 500, lineGap: 2 });
        
        // Standardized spacing: 40px after section titles
        yPosition += calendarHeadingHeight + 40;
        
        // Generate economic calendar data
        const economicEvents = this.getUpcomingEconomicEvents(dateStamp);
        
        const calIntroText =
            'Stay informed of key upcoming economic events and data releases that may impact global markets.';
        doc.fillColor(pdfText)
           .fontSize(10)
           .font('Helvetica')
           .text(calIntroText, 50, yPosition, { width: 500, align: 'justify' });
        yPosition += doc.heightOfString(calIntroText, { width: 500, align: 'justify' }) + 20;
        
        // Create economic calendar table with improved layout
        const tableTop = yPosition;
        // Adjusted column widths to fit within 540px total width (table goes from 50 to 590 = 540px)
        // Date: 65, Time: 58, Event: 170, Country: 48, Forecast: 63, Previous: 63, Impact: 73
        // Total: 65+58+170+48+63+63+73 = 540px exactly
        const colWidths = [65, 58, 170, 48, 63, 63, 73];
        const colPositions = [50, 115, 173, 343, 391, 454, 517];
        
        // Table headers
        const headers = ['Date', 'Time (GMT+8)', 'Event', 'Country', 'Forecast', 'Previous', 'Impact'];
        
        // Draw header background with gradient effect
        doc.rect(50, tableTop, 540, 28)
           .fillColor(brandColors.primary)
           .fill();
        
        // Add subtle border
        doc.rect(50, tableTop, 540, 28)
           .strokeColor(pdfNavy.stroke)
           .lineWidth(1)
           .stroke();
        
        // Draw header text with better spacing
        doc.fillColor('#FFFFFF')
           .fontSize(9.5)
           .font('Helvetica-Bold');
        
        headers.forEach((header, index) => {
            const xPos = colPositions[index] + (index === 2 ? 0 : 5); // Event column left-aligned
            doc.text(header, xPos, tableTop + 9);
        });
        
        yPosition = tableTop + 28;
        
        // Draw table rows with improved styling
        economicEvents.forEach((event, index) => {
            // Check if we need a new page
            if (yPosition > doc.page.height - 100) {
                doc.addPage();
                yPosition = 50;
                // Redraw headers on new page
                doc.rect(50, yPosition, 540, 28)
                   .fillColor(brandColors.primary)
                   .fill();
                
                doc.rect(50, yPosition, 540, 28)
                   .strokeColor(pdfNavy.stroke)
                   .lineWidth(1)
                   .stroke();
                
                doc.fillColor('#FFFFFF')
                   .fontSize(9.5)
                   .font('Helvetica-Bold');
                
                headers.forEach((header, headerIndex) => {
                    const xPos = colPositions[headerIndex] + (headerIndex === 2 ? 0 : 5);
                    doc.text(header, xPos, yPosition + 9);
                });
                
                yPosition += 28;
            }
            
            // Alternate row background for better readability
            if (index % 2 === 0) {
                doc.rect(50, yPosition, 540, 22)
                   .fillColor(pdfNavy.mid)
                   .fill();
            }
            
            // Draw row border
            doc.rect(50, yPosition, 540, 22)
               .strokeColor(pdfNavy.stroke)
               .lineWidth(0.5)
               .stroke();
            
            // Draw row data with better formatting
            doc.fillColor(pdfText)
               .fontSize(9)
               .font('Helvetica');
            
            // Format date to "Mon 12th", "Tue 13th" format
            const formatDateForDisplay = (dateStr) => {
                const date = new Date(dateStr);
                const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
                const dayName = days[date.getDay()];
                const day = date.getDate();
                // Add ordinal suffix (1st, 2nd, 3rd, 4th, etc.)
                const suffix = day % 10 === 1 && day % 100 !== 11 ? 'st' :
                              day % 10 === 2 && day % 100 !== 12 ? 'nd' :
                              day % 10 === 3 && day % 100 !== 13 ? 'rd' : 'th';
                return `${dayName} ${day}${suffix}`;
            };
            
            // Times are already in GMT+8
            const formatTimeWithGMT8 = (timeStr) => {
                if (!timeStr || timeStr === '-') return '-';
                return timeStr;
            };
            
            const rowData = [
                formatDateForDisplay(event.date),
                formatTimeWithGMT8(event.time),
                event.event,
                event.country,
                event.forecast || '-',
                event.previous || '-',
                event.impact
            ];
            
            rowData.forEach((data, dataIndex) => {
                const xPos = colPositions[dataIndex] + (dataIndex === 2 ? 0 : 5);
                const textColor = dataIndex === 6
                    ? (data === 'High' ? '#DC3545' : data === 'Medium' ? '#FF9800' : data === 'Holiday' ? '#94a3b8' : pdfText)
                    : pdfText;
                
                doc.fillColor(textColor)
                   .fontSize(dataIndex === 6 ? 8.5 : 9)
                   .font(dataIndex === 6 ? 'Helvetica-Bold' : 'Helvetica')
                   .text(data || 'n/a', xPos, yPosition + 7);
            });
            
            yPosition += 22;
        });
        
        const tableBottomY = yPosition;

        // Draw table borders (only around the table)
        doc.strokeColor(pdfNavy.stroke)
           .lineWidth(0.5)
           .rect(50, tableTop, 540, tableBottomY - tableTop)
           .stroke();
        
        yPosition = tableBottomY + 14;

        const calendarSummaryTitle = 'NEXT WEEK EXPECTATIONS';
        const calendarSummaryText =
            dateStamp === '2026-04-05'
                ? 'Focus: week of 6–10 Apr 2026 (GMT+8)—China Ching Ming holiday Mon; U.S. ISM Services prices and PMI Mon evening; Durable Goods Tue; EIA crude inventories Wed; 10‑Y auction and FOMC minutes early Thu; Core PCE (MoM/YoY), GDP (Q4), and jobless claims Thu evening; 30‑Y bond auction early Fri; March CPI suite Fri evening. Consensus and prior figures are indicative.'
                : 'Focus: Fed Chair Powell (Mon 30th), China manufacturing PMI and euro area CPI (Tue 31st), U.S. consumer confidence and JOLTS (Tue 31st), ADP and retail sales through ISM and oil inventories (Wed 1st Apr), jobless claims (Thu 2nd), then Good Friday and U.S. employment (Fri 3rd). All times GMT+8; consensus and prior figures are indicative.';
        const calendarSummary = this.normalizePdfHyphens(calendarSummaryText);

        const calendarSummaryHeight = doc.heightOfString(calendarSummary, { width: 520, lineGap: 3, align: 'justify' });
        const summaryBoxHeight = calendarSummaryHeight + 28;

        doc.rect(45, yPosition - 6, 550, summaryBoxHeight)
           .fillColor(pdfNavy.mid)
           .fill();

        doc.fillColor('#ffffff')
           .fontSize(9.5)
           .font('Helvetica-Bold')
           .text(calendarSummaryTitle, 60, yPosition, { width: 520 });

        yPosition += 14;

        doc.fillColor(pdfText)
           .fontSize(9)
           .font('Helvetica')
           .text(calendarSummary, 60, yPosition, { width: 520, lineGap: 3, align: 'justify' });

        yPosition += calendarSummaryHeight + 20;

        // Risk Watchlist Section
        const riskWatchlistTitle = 'RISK WATCHLIST';
        const riskWatchlistItems = [
            'Labor market inflection: payrolls, earnings, and jobless claims could shift rate expectations.',
            'Inflation persistence: CPI prints remain the key hurdle for a sustained risk on move.',
            'Crypto volatility: liquidation driven selloffs can spill into broader risk sentiment.',
            'Commodities whipsaw: gold profit taking and oil headlines keep hedges in focus.'
        ].map((line) => this.normalizePdfHyphens(line));

        const watchlistBoxHeight = 18 + (riskWatchlistItems.length * 16) + 16;
        if (yPosition + watchlistBoxHeight > doc.page.height - 80) {
            doc.addPage();
            yPosition = 50;
        }

        doc.rect(45, yPosition - 6, 550, watchlistBoxHeight)
           .fillColor(pdfNavy.mid)
           .fill()
           .strokeColor(pdfNavy.stroke)
           .lineWidth(0.5)
           .stroke();

        doc.fillColor('#ffffff')
           .fontSize(9.5)
           .font('Helvetica-Bold')
           .text(riskWatchlistTitle, 60, yPosition, { width: 520 });

        yPosition += 14;

        riskWatchlistItems.forEach((item) => {
            doc.fillColor(pdfText)
               .fontSize(9)
               .font('Helvetica-Bold')
               .text('•', 60, yPosition);

            doc.fillColor(pdfText)
               .fontSize(9)
               .font('Helvetica')
               .text(item, 72, yPosition, { width: 510, lineGap: 3, align: 'justify' });

            const itemHeight = doc.heightOfString(item, { width: 510, lineGap: 3, align: 'justify' });
            yPosition += itemHeight + 4;
        });

        yPosition += 12;

        yPosition = this.drawSectorPerformanceAppendix(doc, yPosition, brandColors, pdfText, pdfTextMuted, pdfNavy, dateStamp);
        yPosition += 12;

        // Sources footer + compliance line
        const sourcesText = 'Sources: Reuters; Montanaro Asset Management; AVANTAS Research.';
        const complianceText = 'For informational purposes only. Not investment advice.';

        const sourcesBlockH = 36;
        if (yPosition + sourcesBlockH > doc.page.height - 80) {
            doc.addPage();
            yPosition = 50;
        }

        doc.fillColor(pdfTextMuted)
           .fontSize(7.5)
           .font('Helvetica-Oblique')
           .text(sourcesText, 50, yPosition, { width: 540, align: 'center' });

        yPosition += 12;

        doc.fillColor(pdfTextMuted)
           .fontSize(7.5)
           .font('Helvetica-Oblique')
           .text(complianceText, 50, yPosition, { width: 540, align: 'center' });

        const includeMarketWatch = false;
        if (includeMarketWatch) {
        // MARKET WATCH SECTION - New Page
        doc.addPage();
        yPosition = 50;
        
        // Market Watch Title
        doc.fillColor(brandColors.primary)
           .fontSize(18)
           .font('Helvetica-Bold')
           .text('MARKET WATCH', 50, yPosition);
        
        doc.fillColor(brandColors.gray)
           .fontSize(10)
           .font('Helvetica-Oblique')
           .text('2026 THEMES', 450, yPosition);
        
        yPosition += 35;

        // Market Watch Highlights (sourced themes)
        const highlightsTitle = 'Key Themes This Week';
        doc.fillColor(brandColors.primary)
           .fontSize(12)
           .font('Helvetica-Bold')
           .text(highlightsTitle, 50, yPosition);
        
        yPosition += 18;
        
        const highlightPoints = [
            'WEF Global Risks Report 2026 ranks geoeconomic confrontation as the top near-term risk; risk sentiment remains elevated.',
            'IMF research (Apr 2025) shows geopolitical shocks hit EM equities harder (~2.5% monthly drawdown) and widen EM spreads (~45 bps).',
            'Oil prices remain sensitive to supply disruptions, keeping a mild risk premium in energy markets (Business Insider, Jan 2026).'
        ];
        
        const highlightsHeight = highlightPoints.length * 26 + 20;
        doc.rect(45, yPosition - 6, 510, highlightsHeight)
           .fillColor('#F8F9FA')
           .fill()
           .strokeColor(brandColors.secondary)
           .lineWidth(0.5)
           .stroke();
        
        yPosition += 8;
        
        highlightPoints.forEach((point) => {
            doc.fillColor(brandColors.primary)
               .fontSize(10)
               .font('Helvetica-Bold')
               .text('•', 55, yPosition);
            
            doc.fillColor(brandColors.dark)
               .fontSize(9.5)
               .font('Helvetica')
               .text(point, 70, yPosition, { width: 470, lineGap: 3 });
            
            const pointHeight = doc.heightOfString(point, { width: 470, lineGap: 3 });
            yPosition += pointHeight + 8;
        });
        
        yPosition += 12;
        
        // Helper function to format percentage (one decimal place)
        const formatPercent = (val) => {
            if (val === null || val === undefined || val === '') return '-';
            const num = typeof val === 'string' ? parseFloat(val.replace('%', '')) : val;
            if (isNaN(num)) return '-';
            return num >= 0 ? `+${num.toFixed(1)}%` : `${num.toFixed(1)}%`;
        };
        
        // Helper function to get color for positive/negative
        const getPercentColor = (val) => {
            if (val === null || val === undefined || val === '') return brandColors.dark;
            const num = typeof val === 'string' ? parseFloat(val.replace('%', '')) : val;
            if (isNaN(num)) return brandColors.dark;
            return num >= 0 ? brandColors.success : brandColors.danger;
        };
        
        // 1. S&P 500 Index Sector Returns
        doc.fillColor(brandColors.primary)
           .fontSize(12)
           .font('Helvetica-Bold')
           .text('1. S&P 500 Index Sector Returns', 50, yPosition);
        
        yPosition += 20;
        
        // S&P 500 Sector Data
        const sp500Sectors = [
            { name: 'Comm. Services', mtd: -1.0, ytd: 33.6 },
            { name: 'Info. Tech', mtd: -0.3, ytd: 24.0 },
            { name: 'Industrials', mtd: 1.3, ytd: 19.4 },
            { name: 'Utilities', mtd: -5.1, ytd: 16.0 },
            { name: 'Financials', mtd: 3.1, ytd: 15.0 },
            { name: 'Health Care', mtd: -1.4, ytd: 14.6 },
            { name: 'Materials', mtd: 2.2, ytd: 10.5 },
            { name: 'Energy', mtd: 0.2, ytd: 8.7 },
            { name: 'Discretionary', mtd: 0.8, ytd: 6.0 },
            { name: 'Staples', mtd: -1.6, ytd: 3.9 },
            { name: 'Real Estate', mtd: -2.2, ytd: 3.2 }
        ];
        
        // Table headers
        const sectorTableTop = yPosition;
        doc.rect(50, sectorTableTop, 500, 20)
           .fillColor(brandColors.primary)
           .fill();
        
        doc.fillColor('#FFFFFF')
           .fontSize(9)
           .font('Helvetica-Bold')
           .text('Sector', 55, sectorTableTop + 6)
           .text('Month-To-Date', 200, sectorTableTop + 6)
           .text('Year-To-Date', 350, sectorTableTop + 6);
        
        yPosition = sectorTableTop + 20;
        
        sp500Sectors.forEach((sector, index) => {
            if (yPosition > doc.page.height - 100) {
                doc.addPage();
                yPosition = 50;
            }
            
            // Alternate row background
            if (index % 2 === 0) {
                doc.rect(50, yPosition, 500, 18)
                   .fillColor('#F8F9FA')
                   .fill();
            }
            
            doc.fillColor(brandColors.dark)
               .fontSize(8.5)
               .font('Helvetica')
               .text(sector.name, 55, yPosition + 5);
            
            // MTD
            doc.fillColor(getPercentColor(sector.mtd))
               .fontSize(8.5)
               .font('Helvetica-Bold')
               .text(formatPercent(sector.mtd), 200, yPosition + 5);
            
            // YTD
            doc.fillColor(getPercentColor(sector.ytd))
               .fontSize(8.5)
               .font('Helvetica-Bold')
               .text(formatPercent(sector.ytd), 350, yPosition + 5);
            
            yPosition += 18;
        });
        
        yPosition += 15;
        
        // 2. US Equity Size & Style Returns
        if (yPosition > doc.page.height - 200) {
            doc.addPage();
            yPosition = 50;
        }
        
        doc.fillColor(brandColors.primary)
           .fontSize(12)
           .font('Helvetica-Bold')
           .text('2. US Equity Size & Style Returns', 50, yPosition);
        
        yPosition += 20;
        
        const usEquityData = [
            { size: 'Large', value: { mtd: 0.49, ytd: 13.58 }, core: { mtd: -0.11, ytd: 15.89 }, growth: { mtd: -0.67, ytd: 17.87 } },
            { size: 'Medium', value: { mtd: -0.15, ytd: 8.89 }, core: { mtd: -0.45, ytd: 8.82 }, growth: { mtd: -1.40, ytd: 8.00 } },
            { size: 'Small', value: { mtd: -0.10, ytd: 10.16 }, core: { mtd: -0.74, ytd: 11.29 }, growth: { mtd: -1.33, ytd: 12.36 } }
        ];
        
        const usEquityTableTop = yPosition;
        doc.rect(50, usEquityTableTop, 500, 22)
           .fillColor(brandColors.primary)
           .fill();
        
        doc.rect(50, usEquityTableTop, 500, 22)
           .strokeColor('#1a4d7a')
           .lineWidth(1)
           .stroke();
        
        doc.fillColor('#FFFFFF')
           .fontSize(9.5)
           .font('Helvetica-Bold')
           .text('Size', 55, usEquityTableTop + 7)
           .text('Value', 150, usEquityTableTop + 7)
           .text('Core', 250, usEquityTableTop + 7)
           .text('Growth', 350, usEquityTableTop + 7);
        
        doc.fillColor('#FFFFFF')
           .fontSize(7.5)
           .font('Helvetica')
           .text('MTD / YTD', 150, usEquityTableTop + 15)
           .text('MTD / YTD', 250, usEquityTableTop + 15)
           .text('MTD / YTD', 350, usEquityTableTop + 15);
        
        yPosition = usEquityTableTop + 22;
        
        usEquityData.forEach((row, index) => {
            if (yPosition > doc.page.height - 100) {
                doc.addPage();
                yPosition = 50;
            }
            
            if (index % 2 === 0) {
                doc.rect(50, yPosition, 500, 22)
                   .fillColor('#F8F9FA')
                   .fill();
            }
            
            // Row border
            doc.rect(50, yPosition, 500, 22)
               .strokeColor('#E0E0E0')
               .lineWidth(0.5)
               .stroke();
            
            doc.fillColor(brandColors.dark)
               .fontSize(9)
               .font('Helvetica-Bold')
               .text(row.size, 55, yPosition + 6);
            
            // Value
            doc.fillColor(getPercentColor(row.value.mtd))
               .fontSize(8)
               .font('Helvetica')
               .text(formatPercent(row.value.mtd), 150, yPosition + 4);
            doc.fillColor(getPercentColor(row.value.ytd))
               .fontSize(8)
               .font('Helvetica-Bold')
               .text(formatPercent(row.value.ytd), 150, yPosition + 13);
            
            // Core
            doc.fillColor(getPercentColor(row.core.mtd))
               .fontSize(8)
               .font('Helvetica')
               .text(formatPercent(row.core.mtd), 250, yPosition + 4);
            doc.fillColor(getPercentColor(row.core.ytd))
               .fontSize(8)
               .font('Helvetica-Bold')
               .text(formatPercent(row.core.ytd), 250, yPosition + 13);
            
            // Growth
            doc.fillColor(getPercentColor(row.growth.mtd))
               .fontSize(8)
               .font('Helvetica')
               .text(formatPercent(row.growth.mtd), 350, yPosition + 4);
            doc.fillColor(getPercentColor(row.growth.ytd))
               .fontSize(8)
               .font('Helvetica-Bold')
               .text(formatPercent(row.growth.ytd), 350, yPosition + 13);
            
            yPosition += 22;
        });
        
        yPosition += 15;
        
        // 3. MSCI World Size & Style Returns
        if (yPosition > doc.page.height - 200) {
            doc.addPage();
            yPosition = 50;
        }
        
        doc.fillColor(brandColors.primary)
           .fontSize(12)
           .font('Helvetica-Bold')
           .text('3. MSCI World Size & Style Returns', 50, yPosition);
        
        yPosition += 20;
        
        const msciWorldData = [
            { size: 'Large', value: { mtd: 1.73, ytd: 19.22 }, core: { mtd: 0.74, ytd: 20.24 }, growth: { mtd: -0.17, ytd: 20.87 } },
            { size: 'Medium', value: { mtd: 0.85, ytd: 14.35 }, core: { mtd: 0.67, ytd: 15.25 }, growth: { mtd: 0.31, ytd: 17.62 } },
            { size: 'Small', value: { mtd: 1.32, ytd: 17.62 }, core: { mtd: 0.80, ytd: 17.96 }, growth: { mtd: 0.27, ytd: 18.33 } }
        ];
        
        const msciTableTop = yPosition;
        doc.rect(50, msciTableTop, 500, 22)
           .fillColor(brandColors.primary)
           .fill();
        
        doc.rect(50, msciTableTop, 500, 22)
           .strokeColor('#1a4d7a')
           .lineWidth(1)
           .stroke();
        
        doc.fillColor('#FFFFFF')
           .fontSize(9.5)
           .font('Helvetica-Bold')
           .text('Size', 55, msciTableTop + 7)
           .text('Value', 150, msciTableTop + 7)
           .text('Core', 250, msciTableTop + 7)
           .text('Growth', 350, msciTableTop + 7);
        
        doc.fillColor('#FFFFFF')
           .fontSize(7.5)
           .font('Helvetica')
           .text('MTD / YTD', 150, msciTableTop + 15)
           .text('MTD / YTD', 250, msciTableTop + 15)
           .text('MTD / YTD', 350, msciTableTop + 15);
        
        yPosition = msciTableTop + 22;
        
        msciWorldData.forEach((row, index) => {
            if (yPosition > doc.page.height - 100) {
                doc.addPage();
                yPosition = 50;
            }
            
            if (index % 2 === 0) {
                doc.rect(50, yPosition, 500, 22)
                   .fillColor('#F8F9FA')
                   .fill();
            }
            
            // Row border
            doc.rect(50, yPosition, 500, 22)
               .strokeColor('#E0E0E0')
               .lineWidth(0.5)
               .stroke();
            
            doc.fillColor(brandColors.dark)
               .fontSize(9)
               .font('Helvetica-Bold')
               .text(row.size, 55, yPosition + 6);
            
            // Value
            doc.fillColor(getPercentColor(row.value.mtd))
               .fontSize(8)
               .font('Helvetica')
               .text(formatPercent(row.value.mtd), 150, yPosition + 4);
            doc.fillColor(getPercentColor(row.value.ytd))
               .fontSize(8)
               .font('Helvetica-Bold')
               .text(formatPercent(row.value.ytd), 150, yPosition + 13);
            
            // Core
            doc.fillColor(getPercentColor(row.core.mtd))
               .fontSize(8)
               .font('Helvetica')
               .text(formatPercent(row.core.mtd), 250, yPosition + 4);
            doc.fillColor(getPercentColor(row.core.ytd))
               .fontSize(8)
               .font('Helvetica-Bold')
               .text(formatPercent(row.core.ytd), 250, yPosition + 13);
            
            // Growth
            doc.fillColor(getPercentColor(row.growth.mtd))
               .fontSize(8)
               .font('Helvetica')
               .text(formatPercent(row.growth.mtd), 350, yPosition + 4);
            doc.fillColor(getPercentColor(row.growth.ytd))
               .fontSize(8)
               .font('Helvetica-Bold')
               .text(formatPercent(row.growth.ytd), 350, yPosition + 13);
            
            yPosition += 22;
        });
        
        yPosition += 15;
        
        // 4. MSCI World Index Sector Returns
        if (yPosition > doc.page.height - 200) {
            doc.addPage();
            yPosition = 50;
        }
        
        doc.fillColor(brandColors.primary)
           .fontSize(12)
           .font('Helvetica-Bold')
           .text('4. MSCI World Index Sector Returns', 50, yPosition);
        
        yPosition += 20;
        
        const msciSectors = [
            { name: 'Comm. Services', mtd: -1.2, ytd: 30.9 },
            { name: 'Financials', mtd: 4.6, ytd: 26.1 },
            { name: 'Materials', mtd: 3.9, ytd: 23.4 },
            { name: 'Industrials', mtd: 2.0, ytd: 23.4 },
            { name: 'Info. Tech', mtd: -0.2, ytd: 23.0 },
            { name: 'Utilities', mtd: -3.0, ytd: 21.7 },
            { name: 'Health Care', mtd: -0.9, ytd: 13.2 },
            { name: 'Energy', mtd: -0.4, ytd: 9.8 },
            { name: 'Real Estate', mtd: -1.6, ytd: 7.7 },
            { name: 'Discretionary', mtd: 0.9, ytd: 7.4 },
            { name: 'Staples', mtd: -1.4, ytd: 6.4 }
        ];
        
        const msciSectorTableTop = yPosition;
        doc.rect(50, msciSectorTableTop, 500, 22)
           .fillColor(brandColors.primary)
           .fill();
        
        doc.rect(50, msciSectorTableTop, 500, 22)
           .strokeColor('#1a4d7a')
           .lineWidth(1)
           .stroke();
        
        doc.fillColor('#FFFFFF')
           .fontSize(9.5)
           .font('Helvetica-Bold')
           .text('Sector', 55, msciSectorTableTop + 7)
           .text('Month-To-Date', 200, msciSectorTableTop + 7)
           .text('Year-To-Date', 350, msciSectorTableTop + 7);
        
        yPosition = msciSectorTableTop + 22;
        
        msciSectors.forEach((sector, index) => {
            if (yPosition > doc.page.height - 100) {
                doc.addPage();
                yPosition = 50;
            }
            
            if (index % 2 === 0) {
                doc.rect(50, yPosition, 500, 20)
                   .fillColor('#F8F9FA')
                   .fill();
            }
            
            // Row border
            doc.rect(50, yPosition, 500, 20)
               .strokeColor('#E0E0E0')
               .lineWidth(0.5)
               .stroke();
            
            doc.fillColor(brandColors.dark)
               .fontSize(9)
               .font('Helvetica')
               .text(sector.name, 55, yPosition + 6);
            
            doc.fillColor(getPercentColor(sector.mtd))
               .fontSize(9)
               .font('Helvetica-Bold')
               .text(formatPercent(sector.mtd), 200, yPosition + 6);
            
            doc.fillColor(getPercentColor(sector.ytd))
               .fontSize(9)
               .font('Helvetica-Bold')
               .text(formatPercent(sector.ytd), 350, yPosition + 6);
            
            yPosition += 20;
        });
        
        yPosition += 15;
        
        // 5. US Fixed Income Maturity and Quality Returns
        if (yPosition > doc.page.height - 250) {
            doc.addPage();
            yPosition = 50;
        }
        
        doc.fillColor(brandColors.primary)
           .fontSize(12)
           .font('Helvetica-Bold')
           .text('5. US Fixed Income Maturity and Quality Returns', 50, yPosition);
        
        yPosition += 20;
        
        const usFixedIncome = [
            { quality: 'Government', short: { mtd: 0.33, ytd: 5.17 }, intermed: { mtd: -0.29, ytd: 8.02 }, long: { mtd: -1.73, ytd: 5.59 } },
            { quality: 'Corporate', short: { mtd: 0.41, ytd: 5.88 }, intermed: { mtd: 0.12, ytd: 9.30 }, long: { mtd: -1.04, ytd: 7.44 } },
            { quality: 'High Yield', short: { mtd: 0.54, ytd: 7.71 }, intermed: { mtd: 0.79, ytd: 9.80 }, long: { mtd: -2.01, ytd: 9.90 } }
        ];
        
        const usFixedTableTop = yPosition;
        doc.rect(50, usFixedTableTop, 500, 22)
           .fillColor(brandColors.primary)
           .fill();
        
        doc.rect(50, usFixedTableTop, 500, 22)
           .strokeColor('#1a4d7a')
           .lineWidth(1)
           .stroke();
        
        doc.fillColor('#FFFFFF')
           .fontSize(9.5)
           .font('Helvetica-Bold')
           .text('Quality', 55, usFixedTableTop + 7)
           .text('Short', 150, usFixedTableTop + 7)
           .text('Intermed.', 250, usFixedTableTop + 7)
           .text('Long', 350, usFixedTableTop + 7);
        
        doc.fillColor('#FFFFFF')
           .fontSize(7.5)
           .font('Helvetica')
           .text('MTD / YTD', 150, usFixedTableTop + 15)
           .text('MTD / YTD', 250, usFixedTableTop + 15)
           .text('MTD / YTD', 350, usFixedTableTop + 15);
        
        yPosition = usFixedTableTop + 22;
        
        usFixedIncome.forEach((row, index) => {
            if (yPosition > doc.page.height - 100) {
                doc.addPage();
                yPosition = 50;
            }
            
            if (index % 2 === 0) {
                doc.rect(50, yPosition, 500, 22)
                   .fillColor('#F8F9FA')
                   .fill();
            }
            
            // Row border
            doc.rect(50, yPosition, 500, 22)
               .strokeColor('#E0E0E0')
               .lineWidth(0.5)
               .stroke();
            
            doc.fillColor(brandColors.dark)
               .fontSize(9)
               .font('Helvetica-Bold')
               .text(row.quality, 55, yPosition + 6);
            
            // Short
            doc.fillColor(getPercentColor(row.short.mtd))
               .fontSize(8)
               .font('Helvetica')
               .text(formatPercent(row.short.mtd), 150, yPosition + 4);
            doc.fillColor(getPercentColor(row.short.ytd))
               .fontSize(8)
               .font('Helvetica-Bold')
               .text(formatPercent(row.short.ytd), 150, yPosition + 13);
            
            // Intermediate
            doc.fillColor(getPercentColor(row.intermed.mtd))
               .fontSize(8)
               .font('Helvetica')
               .text(formatPercent(row.intermed.mtd), 250, yPosition + 4);
            doc.fillColor(getPercentColor(row.intermed.ytd))
               .fontSize(8)
               .font('Helvetica-Bold')
               .text(formatPercent(row.intermed.ytd), 250, yPosition + 13);
            
            // Long
            doc.fillColor(getPercentColor(row.long.mtd))
               .fontSize(8)
               .font('Helvetica')
               .text(formatPercent(row.long.mtd), 350, yPosition + 4);
            doc.fillColor(getPercentColor(row.long.ytd))
               .fontSize(8)
               .font('Helvetica-Bold')
               .text(formatPercent(row.long.ytd), 350, yPosition + 13);
            
            yPosition += 22;
        });
        
        yPosition += 15;
        
        // 6. European Fixed Income Maturity and Quality Returns
        if (yPosition > doc.page.height - 200) {
            doc.addPage();
            yPosition = 50;
        }
        
        doc.fillColor(brandColors.primary)
           .fontSize(12)
           .font('Helvetica-Bold')
           .text('6. European Fixed Income Maturity and Quality Returns', 50, yPosition);
        
        yPosition += 20;
        
        const euFixedIncome = [
            { quality: 'Government', short: { mtd: 0.04, ytd: 2.30 }, intermed: { mtd: -0.47, ytd: 2.43 }, long: { mtd: -1.49, ytd: -3.80 } },
            { quality: 'Corporate', short: { mtd: 0.12, ytd: 3.28 }, intermed: { mtd: -0.29, ytd: 3.51 }, long: { mtd: -0.95, ytd: -0.91 } },
            { quality: 'High Yield', short: { mtd: 0.43, ytd: 4.86 }, intermed: { mtd: null, ytd: null }, long: { mtd: null, ytd: null } }
        ];
        
        const euFixedTableTop = yPosition;
        doc.rect(50, euFixedTableTop, 500, 22)
           .fillColor(brandColors.primary)
           .fill();
        
        doc.rect(50, euFixedTableTop, 500, 22)
           .strokeColor('#1a4d7a')
           .lineWidth(1)
           .stroke();
        
        doc.fillColor('#FFFFFF')
           .fontSize(9.5)
           .font('Helvetica-Bold')
           .text('Quality', 55, euFixedTableTop + 7)
           .text('Short', 150, euFixedTableTop + 7)
           .text('Intermed.', 250, euFixedTableTop + 7)
           .text('Long', 350, euFixedTableTop + 7);
        
        doc.fillColor('#FFFFFF')
           .fontSize(7.5)
           .font('Helvetica')
           .text('MTD / YTD', 150, euFixedTableTop + 15)
           .text('MTD / YTD', 250, euFixedTableTop + 15)
           .text('MTD / YTD', 350, euFixedTableTop + 15);
        
        yPosition = euFixedTableTop + 22;
        
        euFixedIncome.forEach((row, index) => {
            if (yPosition > doc.page.height - 100) {
                doc.addPage();
                yPosition = 50;
            }
            
            if (index % 2 === 0) {
                doc.rect(50, yPosition, 500, 22)
                   .fillColor('#F8F9FA')
                   .fill();
            }
            
            // Row border
            doc.rect(50, yPosition, 500, 22)
               .strokeColor('#E0E0E0')
               .lineWidth(0.5)
               .stroke();
            
            doc.fillColor(brandColors.dark)
               .fontSize(9)
               .font('Helvetica-Bold')
               .text(row.quality, 55, yPosition + 6);
            
            // Short
            doc.fillColor(getPercentColor(row.short.mtd))
               .fontSize(8)
               .font('Helvetica')
               .text(formatPercent(row.short.mtd), 150, yPosition + 4);
            doc.fillColor(getPercentColor(row.short.ytd))
               .fontSize(8)
               .font('Helvetica-Bold')
               .text(formatPercent(row.short.ytd), 150, yPosition + 13);
            
            // Intermediate
            doc.fillColor(getPercentColor(row.intermed.mtd))
               .fontSize(8)
               .font('Helvetica')
               .text(formatPercent(row.intermed.mtd), 250, yPosition + 4);
            doc.fillColor(getPercentColor(row.intermed.ytd))
               .fontSize(8)
               .font('Helvetica-Bold')
               .text(formatPercent(row.intermed.ytd), 250, yPosition + 13);
            
            // Long
            doc.fillColor(getPercentColor(row.long.mtd))
               .fontSize(8)
               .font('Helvetica')
               .text(formatPercent(row.long.mtd), 350, yPosition + 4);
            doc.fillColor(getPercentColor(row.long.ytd))
               .fontSize(8)
               .font('Helvetica-Bold')
               .text(formatPercent(row.long.ytd), 350, yPosition + 13);
            
            yPosition += 22;
        });
        
        // Performance Drivers Comment
        yPosition += 25;
        
        // Add background box for comment
        const commentBoxHeight = 85;
        doc.rect(45, yPosition - 5, 510, commentBoxHeight)
           .fillColor(pdfNavy.mid)
           .fill()
           .strokeColor(pdfNavy.stroke)
           .lineWidth(1)
           .stroke();
        
        doc.fillColor('#ffffff')
           .fontSize(10)
           .font('Helvetica-Bold')
           .text('Performance Drivers', 50, yPosition);
        
        yPosition += 18;
        
        const performanceDrivers = `The 2025 market performance reflects several key drivers: (1) Artificial intelligence investment surge, with tech giants allocating $540 billion in AI-related capital expenditures, driving sector concentration and mega-cap outperformance; (2) Federal Reserve policy easing creating favorable conditions for risk assets, with lower rates supporting equity valuations and growth stocks; (3) Sector rotation from defensive to cyclical sectors, with financials and industrials benefiting from economic resilience; (4) Fixed income performance divergence, with short-duration bonds outperforming as yield curve dynamics shifted; (5) International equity strength, particularly in developed markets, reflecting synchronized global growth expectations. The concentration risk remains notable, with mega-cap tech companies representing significant market capitalization, while broader market participation has improved through the year.`;
        
        doc.fillColor(pdfText)
           .fontSize(9)
           .font('Helvetica')
           .text(performanceDrivers, 50, yPosition, { width: 500, lineGap: 4, align: 'justify' });
        
        yPosition += commentBoxHeight - 15;
        
        // Source attribution
        yPosition += 10;
        doc.fillColor(brandColors.lightGray)
           .fontSize(8)
           .font('Helvetica-Oblique')
           .text('Source: Goldman Sachs', 50, yPosition, { align: 'right', width: 500 });

        // Add AVANTAS Research logo at the end of the last page
        try {
            const logoPath = path.join(__dirname, '..', 'assets', 'img', 'favicon.png');
            if (fs.existsSync(logoPath)) {
                const logoWidth = 90;
                const logoHeight = 90;
                const logoY = Math.min(yPosition + 20, doc.page.height - logoHeight - 40);
                const logoX = (doc.page.width - logoWidth) / 2;
                doc.image(logoPath, logoX, logoY, { width: logoWidth, height: logoHeight });
                yPosition = logoY + logoHeight + 6;

                const versionStamp = `Version: ${new Date().toISOString().replace('T', ' ').slice(0, 16)} UTC`;
                doc.fillColor(brandColors.lightGray)
                   .fontSize(7)
                   .font('Helvetica-Oblique')
                   .text(versionStamp, 50, yPosition, { width: doc.page.width - 100, align: 'center' });

                yPosition += 10;
                doc.fillColor(pdfText)
                   .fontSize(8)
                   .font('Helvetica-Bold')
                   .text('AVANTAS Research', 50, yPosition, { width: doc.page.width - 100, align: 'center' });
            }
        } catch (logoError) {
            console.error('Error adding logo:', logoError.message);
        }
        }

        // Footer must not use text({ width }) here: PDFKit's LineWrapper calls continueOnNewPage()
        // when y is near the bottom (wrap() checks nextY > maxY), which appended blank pages and
        // split the two footer lines across pages. Single-line text with lineBreak: false avoids the wrapper.
        const range = doc.bufferedPageRange();
        const totalPages = range.count;
        const footerStamp = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
        const footerPadL = 48;
        const footerInnerW = doc.page.width - 96;

        for (let i = 0; i < range.count; i++) {
            doc.switchToPage(range.start + i);
            const footerY = doc.page.height - 48;
            const pageNum = range.start + i + 1;

            doc.strokeColor(pdfNavy.stroke)
               .lineWidth(0.75)
               .moveTo(48, footerY)
               .lineTo(doc.page.width - 48, footerY)
               .stroke();

            const titleLine = `AVANTAS Weekly Market Intelligence · ${footerStamp}`;
            const pageLine = `Page ${pageNum} of ${totalPages}`;

            doc.fillColor(pdfTextMuted)
               .fontSize(8)
               .font('Helvetica');
            const titleW = doc.widthOfString(titleLine);
            doc.text(titleLine, footerPadL + (footerInnerW - titleW) / 2, footerY + 8, { lineBreak: false });

            doc.fillColor('#cbd5e1')
               .fontSize(7.5)
               .font('Helvetica-Oblique');
            const pageLineW = doc.widthOfString(pageLine);
            doc.text(pageLine, footerPadL + (footerInnerW - pageLineW) / 2, footerY + 22, { lineBreak: false });
        }

        doc.end();
        await pdfWriteDone;

        // Update newsletter preview on website
        this.updateNewsletterPreview(filename);

        return { filepath, filename };
    }

    updateNewsletterPreview(filename) {
        try {
            const newsletterHtmlPath = path.join(__dirname, '..', 'newsletter.html');
            
            if (!fs.existsSync(newsletterHtmlPath)) {
                console.log('📄 Newsletter.html not found, skipping preview update');
                return;
            }
            
            // Read the newsletter.html file
            let htmlContent = fs.readFileSync(newsletterHtmlPath, 'utf8');
            
            // Update the PDF references (convert old format to new format: YYYY-MM-DD.market-newsletter.pdf)
            const oldPdfPattern = /newsletters\/market-newsletter-\d{4}-\d{2}-\d{2}\.pdf/g;
            const newPdfPattern = /newsletters\/\d{4}-\d{2}-\d{2}\.market-newsletter(?:\.[\w-]+)?\.pdf/g;
            const newPdfPath = `newsletters/${filename}`;
            
            // Replace old format (market-newsletter-YYYY-MM-DD.pdf) with new format, or update existing new format
            htmlContent = htmlContent.replace(oldPdfPattern, newPdfPath);
            htmlContent = htmlContent.replace(newPdfPattern, newPdfPath);
            
            // Write the updated content back
            fs.writeFileSync(newsletterHtmlPath, htmlContent, 'utf8');
            
            console.log(`✅ Updated newsletter preview to use: ${filename}`);
            
        } catch (error) {
            console.error('❌ Error updating newsletter preview:', error.message);
        }
    }

    getCachedQualitativeAnalysis(marketData) {
        // Create a cache key based on market data hash
        const dataHash = this.createMarketDataHash(marketData);
        const cacheKey = `qualitative_analysis_${dataHash}`;
        
        // Check cache first
        const cached = this.getCachedData(cacheKey);
        if (cached) {
            console.log('📋 Using cached qualitative analysis');
            return cached;
        }
        
        // Generate new analysis
        console.log('🤖 Generating fresh qualitative analysis');
        const analysis = this.generateQualitativeAnalysis(marketData);
        
        // Cache the result
        this.setCachedData(cacheKey, analysis);
        
        return analysis;
    }

    createMarketDataHash(marketData) {
        // Create a simple hash based on key performance metrics
        const hashData = marketData.map(data => ({
            symbol: data.symbol,
            oneWeekPerf: Math.round(data.oneWeekPerf * 10) / 10,
            oneMonthPerf: Math.round(data.oneMonthPerf * 10) / 10
        }));
        return JSON.stringify(hashData).slice(0, 50); // Use first 50 chars as hash
    }

    generateQualitativeAnalysis(marketData) {
        // Sort by 1W performance to identify top and bottom performers
        const sortedData = marketData.sort((a, b) => b.oneWeekPerf - a.oneWeekPerf);
        const topPerformers = sortedData.slice(0, 3);
        const bottomPerformers = sortedData.slice(-2);
        
        // Calculate average performance
        const avg1W = marketData.reduce((sum, data) => sum + data.oneWeekPerf, 0) / marketData.length;
        const avg1M = marketData.reduce((sum, data) => sum + data.oneMonthPerf, 0) / marketData.length;
        
        // Identify key themes
        const goldData = marketData.find(data => data.name.includes('Gold'));
        const equityData = marketData.filter(data => 
            data.name.includes('S&P') || data.name.includes('Nasdaq') || 
            data.name.includes('Nikkei') || data.name.includes('Hang Seng') ||
            data.name.includes('STOXX') || data.name.includes('CSI')
        );
        const bondData = marketData.filter(data => 
            data.name.includes('Treasury') || data.name.includes('Bond')
        );
        
        let analysis = `This week's market performance reveals several key themes driving global financial markets:\n\n\n`;
        
        // Gold analysis
        if (goldData && goldData.oneWeekPerf > 5) {
            analysis += `GOLD RALLY:\n`;
            analysis += `Gold surged ${goldData.oneWeekPerf.toFixed(1)}% this week, building on its ${goldData.oneMonthPerf.toFixed(1)}% monthly gain.\n`;
            analysis += `This safe-haven rally reflects growing concerns about inflation persistence and potential Fed policy shifts.\n`;
            analysis += `The precious metal's ${goldData.oneYearPerf.toFixed(1)}% annual performance underscores its role as a hedge against currency debasement.\n`;
        }
        
        // Equity market analysis
        const equityAvg = equityData.reduce((sum, data) => sum + data.oneWeekPerf, 0) / equityData.length;
        if (equityAvg > 0) {
            analysis += `EQUITY MOMENTUM:\n`;
            analysis += `Global equity markets posted positive weekly returns, with an average gain of ${equityAvg.toFixed(1)}%.\n`;
            analysis += `Japanese markets led with the Nikkei 225 gaining ${sortedData.find(d => d.name.includes('Nikkei')).oneWeekPerf.toFixed(1)}%.\n`;
            analysis += `European markets showed resilience with the STOXX Europe 50 up ${sortedData.find(d => d.name.includes('STOXX')).oneWeekPerf.toFixed(1)}%.\n`;
        }
        
        // Bond market analysis
        const bondAvg = bondData.reduce((sum, data) => sum + data.oneWeekPerf, 0) / bondData.length;
        if (bondData.length > 0) {
            analysis += `BOND MARKET:\n`;
            analysis += `Fixed income markets showed mixed signals, with corporate bonds (LQD) gaining ${bondData.find(d => d.name.includes('LQD')).oneWeekPerf.toFixed(1)}%.\n`;
            analysis += `Treasury bonds (TLT) rose ${bondData.find(d => d.name.includes('Treasury')).oneWeekPerf.toFixed(1)}%.\n`;
            analysis += `This suggests investors are balancing yield-seeking behavior with duration risk management.\n`;
        }
        
        // Bitcoin analysis
        const bitcoinData = marketData.find(data => data.name.includes('Bitcoin'));
        if (bitcoinData) {
            if (bitcoinData.oneWeekPerf < 0) {
                analysis += `CRYPTO VOLATILITY:\n`;
                analysis += `Bitcoin declined ${Math.abs(bitcoinData.oneWeekPerf).toFixed(1)}% this week.\n`;
                analysis += `This reflects typical crypto market volatility despite its strong ${bitcoinData.oneYearPerf.toFixed(1)}% annual performance.\n`;
                analysis += `The digital asset continues to show high correlation with risk-on sentiment.\n`;
            } else {
                analysis += `CRYPTO STRENGTH:\n`;
                analysis += `Bitcoin gained ${bitcoinData.oneWeekPerf.toFixed(1)}% this week.\n`;
                analysis += `This continues its impressive ${bitcoinData.oneYearPerf.toFixed(1)}% annual rally.\n`;
                analysis += `The digital asset's performance suggests growing institutional adoption and store-of-value demand.\n`;
            }
        }
        
        // Market outlook
        analysis += `MARKET OUTLOOK:\n`;
        analysis += `The week's performance suggests a cautiously optimistic market environment.\n`;
        if (avg1W > 1) {
            analysis += `With average weekly gains of ${avg1W.toFixed(1)}%, investors appear to be pricing in continued economic resilience.\n`;
        } else if (avg1W < -1) {
            analysis += `Despite average weekly declines of ${Math.abs(avg1W).toFixed(1)}%, the market shows signs of selective strength.\n`;
        } else {
            analysis += `The relatively flat average weekly performance of ${avg1W.toFixed(1)}% indicates a balanced market environment.\n`;
        }
        
        analysis += `Key factors to monitor include Fed policy communications, inflation data, and geopolitical developments that could impact the current risk-on sentiment.`;
        
        return analysis;
    }

    async generateCatalystAnalysis(marketData, news = [], catalystOverrides = null, reportDateKey = null) {
        if (Array.isArray(catalystOverrides) && catalystOverrides.length > 0) {
            return catalystOverrides.slice(0, 5);
        }
        // Skip AI generation if OpenAI is not available - use fallback directly
        if (!this.openai) {
            console.log('⚠️  OpenAI not available, using news-based fallback catalysts');
        } else {
            try {
            console.log('🤖 Generating AI-powered catalyst analysis...');
            
            // Prepare market context
        const sortedData = marketData.sort((a, b) => Math.abs(b.oneWeekPerf) - Math.abs(a.oneWeekPerf));
            const topMovers = sortedData.slice(0, 5).map(data => ({
                name: data.name,
                symbol: data.symbol,
                oneWeekPerf: data.oneWeekPerf.toFixed(1),
                oneMonthPerf: data.oneMonthPerf.toFixed(1)
            }));
            
            const topNews = news.slice(0, 10).map(n => `- ${n.title} (${n.source})`).join('\n');
            
            const prompt = `As a senior market analyst, identify and analyze the TOP 5 KEY CATALYSTS that are driving or will drive market movements this week.

MARKET PERFORMANCE DATA:
${topMovers.map(m => `${m.name} (${m.symbol}): 1W ${m.oneWeekPerf}%, 1M ${m.oneMonthPerf}%`).join('\n')}

TOP NEWS HEADLINES:
${topNews || 'No recent news available'}

For each of the 5 catalysts, provide:
1. Title (concise, specific)
2. Description (2-3 sentences explaining the catalyst and its significance)
3. Market Impact (1-2 sentences on how this affects different asset classes/sectors)

Format your response as JSON array with this structure:
[
  {
    "title": "Catalyst Title",
    "description": "Detailed description...",
    "marketImpact": "Impact analysis..."
  },
  ...
]

Return ONLY valid JSON, no additional text.`;

            try {
                const response = await this.openai.chat.completions.create({
                    model: "gpt-4",
                    messages: [
                        {
                            role: "system",
                            content: "You are a senior market analyst. Analyze market catalysts and return ONLY valid JSON arrays. Be specific, data-driven, and actionable."
                        },
                        {
                            role: "user",
                            content: prompt
                        }
                    ],
                    max_tokens: 1500,
                    temperature: 0.7
                });
                
                const content = response.choices[0].message.content.trim();
                // Try to parse as JSON object or array
                let parsed;
                try {
                    parsed = JSON.parse(content);
                    // If it's an object with a catalysts key, extract it
                    if (parsed.catalysts) {
                        parsed = parsed.catalysts;
                    } else if (Array.isArray(parsed)) {
                        // Already an array
                    } else {
                        // Try to find array in the response
                        const arrayMatch = content.match(/\[[\s\S]*\]/);
                        if (arrayMatch) {
                            parsed = JSON.parse(arrayMatch[0]);
                        } else {
                            throw new Error('No valid array found');
                        }
                    }
                } catch (parseError) {
                    // Try to extract JSON from markdown code blocks
                    const jsonMatch = content.match(/```(?:json)?\s*(\[[\s\S]*?\])\s*```/);
                    if (jsonMatch) {
                        parsed = JSON.parse(jsonMatch[1]);
                    } else {
                        throw parseError;
                    }
                }
                
                if (Array.isArray(parsed) && parsed.length > 0) {
                    const mapped = parsed.slice(0, 5).map(cat => ({
                        title: cat.title || 'Market Catalyst',
                        description: cat.description || '',
                        marketImpact: cat.marketImpact || ''
                    }));
                    return this.applyWeeklyLeadCatalystFirst(mapped, reportDateKey);
                }
            } catch (openaiError) {
                console.log('  → OpenAI failed, trying Grok...');
                // Try Grok as fallback
                const grokResponse = await axios.post('https://api.x.ai/v1/chat/completions', {
                    model: 'grok-beta',
                    messages: [
                        {
                            role: 'system',
                            content: 'You are a senior market analyst. Analyze market catalysts and return ONLY valid JSON arrays. Be specific, data-driven, and actionable.'
                        },
                        {
                            role: 'user',
                            content: prompt
                        }
                    ],
                    max_tokens: 1500,
                    temperature: 0.7
                }, {
                    headers: {
                        'Authorization': `Bearer ${this.grokKey}`,
                        'Content-Type': 'application/json'
                    }
                });
                
                const content = grokResponse.data.choices[0].message.content.trim();
                const arrayMatch = content.match(/\[[\s\S]*\]/);
                if (arrayMatch) {
                    const parsed = JSON.parse(arrayMatch[0]);
                    if (Array.isArray(parsed) && parsed.length > 0) {
                        const mapped = parsed.slice(0, 5).map(cat => ({
                            title: cat.title || 'Market Catalyst',
                            description: cat.description || '',
                            marketImpact: cat.marketImpact || ''
                        }));
                        return this.applyWeeklyLeadCatalystFirst(mapped, reportDateKey);
                    }
                }
            }
            } catch (error) {
                console.log('  → AI generation failed, using news-based fallback catalysts');
            }
        }
        
        // Fallback to news-based and data-driven analysis (always runs)
        // Sort by 1W performance to identify key movers (absolute value for biggest moves)
        const sortedData = [...marketData].sort((a, b) => Math.abs(b.oneWeekPerf) - Math.abs(a.oneWeekPerf));
        // Also sort by actual performance for top/bottom performers
        const sortedByPerformance = [...marketData].sort((a, b) => b.oneWeekPerf - a.oneWeekPerf);
        const topPerformer = sortedByPerformance[0];
        const bottomPerformer = sortedByPerformance[sortedByPerformance.length - 1];
        const avg1W = marketData.reduce((sum, data) => sum + data.oneWeekPerf, 0) / marketData.length;
        
        // Identify the top 5 catalysts based on market impact and news
        const catalysts = [];

        // Curated catalysts (refreshed for 2026: geopolitics, policy, AI capex, dispersion — not headline‑of‑the‑day)
        const curatedCatalysts = [
            {
                title: 'Middle East tensions & oil as the macro transmission channel',
                description: 'Late‑Q1 2026 commentary treats energy as the first‑order shock absorber for Middle East risk: crude and energy equities have repriced a geopolitical premium, while analysts debate persistence against spare capacity, inventories, and diplomacy (see also Amundi Global Investment Views, Mar 2026).',
                marketImpact: 'Energy, shipping, and defense factors can outperform on risk; duration and long‑duration growth remain sensitive if oil feeds headline inflation expectations.',
                links: [
                    { label: 'Reuters: Middle East & oil markets', url: 'https://www.reuters.com/world/middle-east/' },
                    { label: 'IEA: oil market reports', url: 'https://www.iea.org/reports/oil-market-report' }
                ]
            },
            {
                title: 'Fed patience: sticky inflation vs limited easing room',
                description: 'Disinflation is ongoing but inflation remains above target in many models, so policymakers emphasize data dependence. Institutional base cases often embed only a couple of Fed cuts later in 2026 unless labour markets deteriorate—keeping the front end of the curve reactive to CPI, payrolls, and guidance.',
                marketImpact: 'Misalignment between dovish pricing and central‑bank caution whipsaws yields and style leadership (growth vs value, quality vs junk).',
                links: [
                    { label: 'Federal Reserve: monetary policy', url: 'https://www.federalreserve.gov/monetarypolicy.htm' },
                    { label: 'CME FedWatch', url: 'https://www.cmegroup.com/markets/interest-rates/cme-fedwatch-tool.html' }
                ]
            },
            {
                title: 'AI capex wave vs software & multiple compression',
                description: 'Hyperscaler and enterprise spend on accelerators, power, and datacentres remains a dominant capex story, while application software faces tougher growth‑per‑dollar hurdles. Rotation toward AI infrastructure, semis, and “real economy” quality is a recurring theme in strategy notes.',
                marketImpact: 'Hardware and industrial beneficiaries can decouple from long‑duration SaaS; crowding and concentration in U.S. megacaps keep tail‑risk in factor unwinds.',
                links: [
                    { label: 'Semiconductor industry context (SIA)', url: 'https://www.semiconductors.org/' }
                ]
            },
            {
                title: 'Regional dispersion: US softness vs divergent Asia/Europe drivers',
                description: 'Cross‑region equity performance is driven by different engines: U.S. breadth is patchy, Europe is sensitive to energy and rates, Japan balances fiscal expectations and the yen, while China policy and trade headlines still move EM risk. One‑month returns can diverge sharply from one‑week noise.',
                marketImpact: 'Global allocators lean on country and factor selection; a single “risk‑on” beta is often too blunt.',
                links: [
                    { label: 'FT: markets', url: 'https://www.ft.com/markets' }
                ]
            },
            {
                title: 'Credit & liquidity: IG carry vs duration risk',
                description: 'Investment‑grade credit still offers carry in a range‑bound rate regime, but spread and duration risk rise if growth surprises to the downside or volatility spills from equities into fund flows.',
                marketImpact: 'Credit and rates sleeves act as the volatility buffer when equity dispersion is high; HY and EM are more beta‑like.',
                links: [
                    { label: 'BIS: global liquidity', url: 'https://www.bis.org/' }
                ]
            }
        ];

        // Seed catalysts with curated items to ensure specific, detailed coverage
        curatedCatalysts.forEach((item) => {
            if (catalysts.length < 4) {
                catalysts.push(item);
            }
        });
        
        // PRIORITY 1: Weak Labor Market Data (if this is the week with weak NFP)
        // Check if we're in early January 2026 and gold is the top performer (indicating weak jobs data week)
        const goldData = marketData.find(data => data.name.includes('Gold'));
        const isWeakJobsWeek = goldData && goldData.oneWeekPerf > 3.5; // Gold typically rallies on weak economic data
        if (isWeakJobsWeek && !catalysts.some(c => c.title.includes('Labor') || c.title.includes('Payroll'))) {
            catalysts.push({
                title: 'Labor Data Softens: Policy Path Back in Focus',
                description: `The latest payrolls print came in below expectations, reinforcing the view that labor conditions are cooling. The data is encouraging markets to price a more patient policy path while keeping growth concerns in the foreground.`,
                marketImpact: `Softer labor data can support risk assets via lower rate expectations, but it also raises questions about demand momentum. Cyclicals and high-duration assets tend to react most to the policy signal.`
            });
        }
        
        // PRIORITY 1b: Top weekly performers (if not weak jobs week)
        if (!isWeakJobsWeek && topPerformer && Math.abs(topPerformer.oneWeekPerf) > 1.5) {
            const performanceType = topPerformer.oneWeekPerf > 0 ? 'upswing' : 'pullback';
            const direction = topPerformer.oneWeekPerf > 0 ? 'gains' : 'losses';
            catalysts.push({
                title: `${topPerformer.name} Leads the Tape`,
                description: `${topPerformer.name} delivered a ${Math.abs(topPerformer.oneWeekPerf).toFixed(1)}% weekly ${performanceType}, outpacing the market average of ${avg1W.toFixed(1)}%. The move signals a shift in positioning and highlights where investors are finding momentum.`,
                marketImpact: `Leadership tends to attract incremental flows and can drive short-term factor rotation. Watch for spillovers into correlated assets and sectors.`
            });
        }
        
        // PRIORITY 2: Gold rally (if significant and not already covered by weak jobs catalyst)
        if (catalysts.length < 5) {
            if (goldData && Math.abs(goldData.oneWeekPerf) > 2 && !catalysts.some(c => c.title.includes('Gold'))) {
                // Check if precious metals broadly rallied (silver, platinum mentioned in exec summary)
                const hasPreciousMetalsRally = goldData.oneWeekPerf > 3;
                catalysts.push({
                    title: `Safe-Haven Bid: Gold Up ${Math.abs(goldData.oneWeekPerf).toFixed(1)}%`,
                    description: `Gold advanced strongly this week, with broader precious metals also firmer. The rally points to risk aversion and hedging demand, likely tied to macro uncertainty and rate-path sensitivity.`,
                    marketImpact: `Safe-haven inflows often coincide with a softer USD and lower real yields. It typically supports defensives and inflation-hedge positioning.`
                });
            }
        }
        
        // PRIORITY 3: International markets (if significant moves, especially Nikkei)
        if (catalysts.length < 5) {
            const internationalData = marketData.filter(data => 
                data.name.includes('Nikkei') || data.name.includes('Hang Seng') || 
                data.name.includes('CSI') || data.name.includes('STOXX')
            );
            if (internationalData.length > 0) {
                const topInternational = internationalData.reduce((max, data) => 
                    Math.abs(data.oneWeekPerf) > Math.abs(max.oneWeekPerf) ? data : max
                );
                const intlAvg = internationalData.reduce((sum, data) => sum + data.oneWeekPerf, 0) / internationalData.length;
                const nikkeiData = internationalData.find(d => d.name.includes('Nikkei'));
                
                if (Math.abs(intlAvg) > 1 && !catalysts.some(c => c.title.includes('International'))) {
                    // Special handling for Nikkei if it's the top performer
                    if (nikkeiData && nikkeiData.oneWeekPerf > 3.5) {
                        catalysts.push({
                            title: `International Leadership: Nikkei Jumps ${nikkeiData.oneWeekPerf.toFixed(1)}%`,
                            description: `Japan led global peers this week as the Nikkei outperformed, reinforcing the diversification case outside the US. Regional policy support and valuation differentials continue to draw incremental flows.`,
                            marketImpact: `Sustained international leadership encourages cross-border allocation and can temper US concentration risk in global portfolios.`
                        });
                    } else {
                        catalysts.push({
                            title: `International Markets: ${topInternational.name} Sets the Pace`,
                            description: `International equities posted ${intlAvg > 0 ? 'gains' : 'losses'} on average (${intlAvg.toFixed(1)}%); ${topInternational.name} led with a ${topInternational.oneWeekPerf.toFixed(1)}% weekly move. Divergent regional outcomes highlight the importance of selective exposure.`,
                            marketImpact: `${intlAvg > 0 ? 'International strength supports diversification and could broaden leadership beyond US mega-cap dominance.' : 'International weakness signals global growth anxiety and reinforces defensive positioning.'}`
                        });
                    }
                }
            }
        }
        
        // PRIORITY 4: Market Breadth Improvement / Small-Cap Outperformance (if relevant)
        // Check if this is a week with improved market breadth (small-cap/value outperformance)
        if (catalysts.length < 5) {
        const equityData = marketData.filter(data => 
                data.name.includes('S&P') || data.name.includes('Nasdaq')
        );
            if (equityData.length > 0) {
        const equityAvg = equityData.reduce((sum, data) => sum + data.oneWeekPerf, 0) / equityData.length;
                const hasImprovedBreadth = equityAvg > 1 && equityAvg < 2.5; // Modest gains suggest breadth improvement
                
                if (hasImprovedBreadth && !catalysts.some(c => c.title.includes('Equity Markets') || c.title.includes('Market Breadth') || c.title.includes('S&P') || c.title.includes('Nasdaq'))) {
                    const topEquity = equityData.reduce((max, data) => 
                        data.oneWeekPerf > max.oneWeekPerf ? data : max
                    );
            catalysts.push({
                        title: `Breadth Broadens in US Equities`,
                        description: `US equities advanced on balance (${equityAvg.toFixed(1)}%), with broader participation beyond the leaders. ${topEquity.name} outperformed at ${topEquity.oneWeekPerf.toFixed(1)}%, suggesting rotation into under-owned areas.`,
                        marketImpact: `Improving breadth reduces concentration risk and tends to support a more durable rally across sectors and styles.`
                    });
                } else if (Math.abs(equityAvg) > 1 && !catalysts.some(c => c.title.includes('Equity Markets') || c.title.includes('S&P') || c.title.includes('Nasdaq'))) {
                    const topEquity = equityData.reduce((max, data) => 
                        data.oneWeekPerf > max.oneWeekPerf ? data : max
                    );
                    catalysts.push({
                        title: `US Equity Momentum: ${topEquity.name} Outperforms`,
                        description: `US equities averaged ${equityAvg.toFixed(1)}% on the week, led by ${topEquity.name} at ${topEquity.oneWeekPerf.toFixed(1)}%. The move reflects shifting risk appetite and positioning into the week’s winners.`,
                        marketImpact: `${equityAvg > 0 ? 'Positive equity momentum supports risk-taking and cyclical exposure while fundamentals remain supportive.' : 'Weak equity momentum tilts portfolios toward defensives and quality balance sheets.'}`
                    });
                }
            }
        }
        
        // PRIORITY 5: News-based catalysts (if available)
        if (news && news.length > 0) {
            const topNewsItems = news.slice(0, 5);
            topNewsItems.forEach((article, idx) => {
                if (catalysts.length < 5 && article && article.title) {
                    const title = article.title || '';
                    let catalystTitle = '';
                    let catalystDesc = '';
                    
                    if (title.toLowerCase().includes('fed') || title.toLowerCase().includes('federal reserve') || title.toLowerCase().includes('interest rate') || title.toLowerCase().includes('rate cap')) {
                        catalystTitle = 'Rates & Fed: Policy Expectations Reprice';
                        catalystDesc = `${title}. Headlines on rates are reshaping expectations for the policy path and the discount rate across risk assets.`;
                    } else if (title.toLowerCase().includes('earnings') || title.toLowerCase().includes('profit') || title.toLowerCase().includes('apple') || title.toLowerCase().includes('nvidia') || title.toLowerCase().includes('intel')) {
                        catalystTitle = 'Earnings Tone Sets Sector Leadership';
                        catalystDesc = `${title}. Results and guidance are driving sector dispersion and near-term positioning.`;
                    } else if (title.toLowerCase().includes('inflation') || title.toLowerCase().includes('cpi') || title.toLowerCase().includes('ppi')) {
                        catalystTitle = 'Inflation Print Guides the Policy Path';
                        catalystDesc = `${title}. Inflation data remains the key input for rate expectations and real-yield moves.`;
                    } else if (title.toLowerCase().includes('ces') || title.toLowerCase().includes('consumer electronics') || (title.toLowerCase().includes('ai') && title.toLowerCase().includes('nvidia'))) {
                        catalystTitle = 'AI Product Cycle Lifts Tech Sentiment';
                        catalystDesc = `${title}. Product announcements and AI adoption stories continue to influence tech leadership.`;
                    } else if (title.toLowerCase().includes('crypto') || title.toLowerCase().includes('bitcoin') || title.toLowerCase().includes('a16z') || title.toLowerCase().includes('stablecoin')) {
                        catalystTitle = 'Crypto Pulse Reflects Risk Appetite';
                        catalystDesc = `${title}. Digital-asset moves are feeding into broader risk sentiment and liquidity expectations.`;
                    } else if (title.toLowerCase().includes('china') || title.toLowerCase().includes('trade')) {
                        catalystTitle = 'China/Trade Headlines Move Global Risk';
                        catalystDesc = `${title}. Policy and trade signals are driving cross-border risk sentiment and sector rotation.`;
                    } else {
                        // Try to create a more meaningful catalyst from the news title
                        // Extract key themes and create a better title
                        let theme = '';
                        if (title.toLowerCase().includes('trump') || title.toLowerCase().includes('president')) {
                            theme = 'Political Developments';
                            catalystTitle = 'Policy Headlines Steer Sentiment';
                            catalystDesc = `${title}. Policy developments are shaping risk appetite and sector positioning.`;
                        } else if (title.toLowerCase().includes('trade') || title.toLowerCase().includes('tariff')) {
                            theme = 'Trade Policy';
                            catalystTitle = 'Trade Policy: Tariff Risk Repriced';
                            catalystDesc = `${title}. Trade rhetoric is filtering into growth expectations and multinational exposure.`;
                        } else if (title.toLowerCase().includes('geopolitical') || title.toLowerCase().includes('war') || title.toLowerCase().includes('conflict')) {
                            theme = 'Geopolitical Risk';
                            catalystTitle = 'Geopolitical Risk Premium Re-emerges';
                            catalystDesc = `${title}. Heightened risk is supporting safe havens and lifting volatility.`;
                        } else {
                            // Extract key words from title for a more specific catalyst
                            const shortTitle = title.length > 60 ? title.substring(0, 60) + '...' : title;
                            // Only use "Market Development" as a last resort - try to be more specific
                            const keywords = title.toLowerCase().split(' ').filter(w => w.length > 4).slice(0, 2).join(' ');
                            catalystTitle = keywords ? `${keywords.charAt(0).toUpperCase() + keywords.slice(1)}: Market Implications` : `Market Development: ${shortTitle}`;
                            catalystDesc = `${title}. Markets are adjusting positioning around the implied growth, policy, or sector implications.`;
                        }
                    }
                    
                    // Generate unique market impact with positive/neutral/negative indicators for asset classes
                    let marketImpact = '';
                    if (title.toLowerCase().includes('fed') || title.toLowerCase().includes('federal reserve') || title.toLowerCase().includes('interest rate') || title.toLowerCase().includes('rate cap')) {
                        marketImpact = 'Rate expectations move the discount rate and quickly reprice duration, defensives, and financials.';
                    } else if (title.toLowerCase().includes('earnings') || title.toLowerCase().includes('profit') || title.toLowerCase().includes('apple') || title.toLowerCase().includes('nvidia') || title.toLowerCase().includes('intel')) {
                        marketImpact = 'Earnings surprises drive sector dispersion and near-term factor rotation.';
                    } else if (title.toLowerCase().includes('inflation') || title.toLowerCase().includes('cpi') || title.toLowerCase().includes('ppi')) {
                        marketImpact = 'Inflation prints influence real yields, growth multiples, and commodity hedges.';
                    } else if (title.toLowerCase().includes('ces') || title.toLowerCase().includes('consumer electronics') || (title.toLowerCase().includes('ai') && title.toLowerCase().includes('nvidia'))) {
                        marketImpact = 'AI product momentum supports growth leadership and risk-on positioning.';
                    } else if (title.toLowerCase().includes('crypto') || title.toLowerCase().includes('bitcoin') || title.toLowerCase().includes('a16z') || title.toLowerCase().includes('stablecoin')) {
                        marketImpact = 'Crypto moves often track liquidity and risk appetite, spilling into tech sentiment.';
                    } else if (title.toLowerCase().includes('china') || title.toLowerCase().includes('trade')) {
                        marketImpact = 'China and trade signals influence EM risk, commodities, and global cyclicals.';
                    } else {
                        marketImpact = 'Headline risk can alter positioning and drive short-term volatility.';
                    }
                    
                    const topicQuery = encodeURIComponent((article.title || 'market catalyst').slice(0, 80));
                    catalysts.push({
                        title: catalystTitle,
                        description: catalystDesc,
                        marketImpact: marketImpact,
                        links: [
                            ...(article.url ? [{ label: article.source || 'Article', url: article.url }] : []),
                            { label: 'More on this topic', url: `https://news.google.com/search?q=${topicQuery}` }
                        ]
                    });
                }
            });
        }
        
        // PRIORITY 6: Bond market catalyst (if significant move and not already covered)
        if (catalysts.length < 5) {
        const bondData = marketData.filter(data => 
            data.name.includes('Treasury') || data.name.includes('Bond')
        );
        if (bondData.length > 0) {
            const treasuryData = bondData.find(d => d.name.includes('Treasury'));
            const corpBondData = bondData.find(d => d.name.includes('LQD'));
            
                if (treasuryData && Math.abs(treasuryData.oneWeekPerf) > 0.5 && !catalysts.some(c => c.title.includes('Bond'))) {
                catalysts.push({
                        title: `Rates Move: Treasuries Shift ${Math.abs(treasuryData.oneWeekPerf).toFixed(1)}%`,
                        description: `Treasuries moved ${treasuryData.oneWeekPerf > 0 ? 'higher' : 'lower'} this week as policy expectations adjusted. Credit conditions were ${corpBondData ? (corpBondData.oneWeekPerf > 0 ? 'supportive' : 'softer') : 'mixed'} with LQD at ${corpBondData ? Math.abs(corpBondData.oneWeekPerf).toFixed(1) : '0.0'}%.`,
                        marketImpact: `${treasuryData.oneWeekPerf > 0 ? 'Falling yields support duration assets and defensives.' : 'Rising yields pressure duration and favor cyclicals/financials.'}`
                    });
                }
            }
        }
        
        // PRIORITY 7: Bitcoin/Crypto catalyst (if significant move and not already covered)
        if (catalysts.length < 5) {
        const bitcoinData = marketData.find(data => data.name.includes('Bitcoin'));
            if (bitcoinData && Math.abs(bitcoinData.oneWeekPerf) > 1.5 && !catalysts.some(c => c.title.includes('Bitcoin') || c.title.includes('Cryptocurrency'))) {
            catalysts.push({
                    title: `Crypto Signal: Bitcoin ${bitcoinData.oneWeekPerf > 0 ? 'Rises' : 'Falls'} ${Math.abs(bitcoinData.oneWeekPerf).toFixed(1)}%`,
                    description: `Bitcoin’s weekly move reflects shifts in liquidity expectations and risk appetite across speculative assets.`,
                    marketImpact: `${bitcoinData.oneWeekPerf > 0 ? 'Positive crypto momentum often aligns with risk-on positioning.' : 'Crypto weakness often coincides with de-risking and tighter liquidity.'}`
                });
            }
        }
        
        // PRIORITY 8: Economic calendar-based catalyst (if not already covered)
        if (catalysts.length < 5 && !catalysts.some(c => c.title.includes('Economic') || c.title.includes('CPI') || c.title.includes('Retail Sales'))) {
            catalysts.push({
                title: 'Macro Calendar: Data Risk in Focus',
                description: 'Upcoming macro releases will be the key swing factor for rates and risk assets, especially inflation and growth indicators.',
                marketImpact: 'Surprises can quickly move yields, FX, and equity factor leadership.'
            });
        }
        
        // PRIORITY 9: Second top performer (if significant and not already covered)
        if (catalysts.length < 5 && sortedByPerformance.length > 1) {
            const secondPerformer = sortedByPerformance[1];
            if (secondPerformer && Math.abs(secondPerformer.oneWeekPerf) > 1.5 && !catalysts.some(c => c.title.includes(secondPerformer.name))) {
                catalysts.push({
                    title: `${secondPerformer.name}: Secondary Momentum Signal`,
                    description: `${secondPerformer.name} moved ${secondPerformer.oneWeekPerf.toFixed(1)}% this week, reinforcing dispersion across assets versus the market average of ${avg1W.toFixed(1)}%.`,
                    marketImpact: `Secondary leadership often shapes short-term rotation and relative-value positioning.`
                });
            }
        }
        
        // Final fallback - ensure we have exactly 5 catalysts with dynamic content
        while (catalysts.length < 5) {
            const currentAvg1W = marketData.reduce((sum, data) => sum + data.oneWeekPerf, 0) / marketData.length;
            const positiveCount = marketData.filter(d => d.oneWeekPerf > 0).length;
            const negativeCount = marketData.length - positiveCount;
            const sentiment = currentAvg1W > 1 ? 'bullish' : currentAvg1W < -1 ? 'bearish' : 'mixed';
            const marketBreadth = positiveCount > negativeCount ? 'broad-based strength' : positiveCount < negativeCount ? 'broad-based weakness' : 'mixed performance';
            
            // Avoid duplicate sentiment catalysts
            if (!catalysts.some(c => c.title.includes('Market Sentiment'))) {
            catalysts.push({
                    title: `Market Sentiment: ${sentiment.charAt(0).toUpperCase() + sentiment.slice(1)} Tone, ${marketBreadth}`,
                    description: `Average weekly performance is ${currentAvg1W.toFixed(1)}% with ${positiveCount} of ${marketData.length} assets higher, signaling ${marketBreadth}.`,
                    marketImpact: `Breadth ${positiveCount > negativeCount ? 'supports' : 'challenges'} trend persistence and informs risk positioning.`
                });
            } else {
                // If sentiment catalyst already exists, add a generic market dynamics one
                const remainingAssets = marketData.filter(d => !catalysts.some(c => c.title.includes(d.name)));
                if (remainingAssets.length > 0) {
                    const randomAsset = remainingAssets[0];
                    catalysts.push({
                        title: `${randomAsset.name}: Weekly Move ${randomAsset.oneWeekPerf.toFixed(1)}%`,
                        description: `${randomAsset.name} posted a ${randomAsset.oneWeekPerf > 0 ? 'gain' : 'decline'} that adds to cross-asset dispersion.`,
                        marketImpact: `Relative moves like this can influence flows and tactical positioning.`
                    });
                } else {
                    // Last resort - generic market dynamics
                    catalysts.push({
                        title: 'Market Dynamics: Cross-Asset Dispersion',
                        description: 'Relative performance across equities, rates, and commodities is guiding positioning decisions this week.',
                        marketImpact: 'Dispersion tends to amplify rotation and short-term volatility.'
                    });
                }
            }
        }
        
        const filtered = catalysts.filter(c => !/market analysis:: market implications/i.test(c.title || ''));
        return this.applyWeeklyLeadCatalystFirst(filtered, reportDateKey);
    }

    async generateExecutiveSummary(marketData, news = [], reportDateKey = null) {
        // Handle empty market data
        if (!marketData || marketData.length === 0) {
            return "Market data is currently unavailable. Please check back later for updated market analysis and performance metrics.";
        }

        const formatPerfValue = (value) => (Number.isFinite(value) ? value.toFixed(1) : '0.0');
        const dateKey = reportDateKey || new Date().toISOString().slice(0, 10);
        const getAsset = (name) => marketData.find((data) => data && data.name === name);

        const lateMar2026OverviewRecap =
            'The final week of March 2026 saw a decisive "risk-off" rotation as investors fled growth for defensive hedges. Energy (XLE) was the global leader, gaining 2.9% in the US and over 1.0% in Europe and Asia, fueled by persistent supply concerns. In contrast, the previous drivers of market momentum, Technology (XLK) and Communication Services (XLC), faced a sharp reset, dropping 2.0% and 2.3% respectively as "higher-for-longer" rate signals rattled high-valuation stocks.\n\nWhile US defensive plays like Staples (XLP) and Utilities (XLU) saw modest inflows, Financials (XLF) took a notable 2.5% hit on tightening credit anxieties. Regionally, Europe\'s STOXX 600 managed a marginal 0.3% gain through late-week stabilization, while Asian markets suffered a deeper 1.7% pullback, disproportionately squeezed by rising energy costs in their manufacturing hubs. Overall, the week highlights a transition from AI-driven exuberance toward a cautious, macro-sensitive environment prioritizing yield over growth.';

        const weeklyExecutiveSummaryOverrides = {
            '2026-02-01': () => {
                const gold = getAsset('Gold (USD/oz)');
                const bitcoin = getAsset('Bitcoin (BTC-USD)');
                const hangSeng = getAsset('Hang Seng Index (Hong Kong)');
                const spx = getAsset('S&P 500');

                return `Markets were mixed this week: gold surged ${formatPerfValue(gold?.oneWeekPerf)}% while bitcoin slid ${formatPerfValue(bitcoin?.oneWeekPerf)}%, and equities were uneven with the Hang Seng up ${formatPerfValue(hangSeng?.oneWeekPerf)}% and the S&P 500 near ${formatPerfValue(spx?.oneWeekPerf)}%. The Fed held rates steady in late January, while recent breadth data (Capital Group/FactSet) show non‑Mag 7 stocks driving a larger share of 2025 returns, supporting a cautious but improving risk backdrop.`;
            },
            '2026-02-08': () => {
                const formatSigned = (value) =>
                    Number.isFinite(value) ? `${value >= 0 ? '+' : ''}${value.toFixed(1)}%` : 'N/A';
                const gold = getAsset('Gold (USD/oz)');
                const bitcoin = getAsset('Bitcoin (BTC-USD)');
                const hangSeng = getAsset('Hang Seng Index (Hong Kong)');
                const spx = getAsset('S&P 500');
                const nasdaq = getAsset('Nasdaq 100');
                const stoxx = getAsset('STOXX Europe 50');
                const nikkei = getAsset('Nikkei 225 (Japan)');

                return `Risk appetite softened into the weekend as bitcoin slid ${formatSigned(bitcoin?.oneWeekPerf)} and Asian equities lagged (Hang Seng ${formatSigned(hangSeng?.oneWeekPerf)}), while the S&P 500 was roughly flat at ${formatSigned(spx?.oneWeekPerf)} and Nasdaq held up at ${formatSigned(nasdaq?.oneWeekPerf)}. Fed officials left policy unchanged at 3.50%–3.75% and San Francisco Fed President Mary Daly called the outlook “precarious” (Reuters), reinforcing a cautious tone even as Europe and Japan posted modest gains (STOXX ${formatSigned(stoxx?.oneWeekPerf)}, Nikkei ${formatSigned(nikkei?.oneWeekPerf)}) and gold ended slightly lower at ${formatSigned(gold?.oneWeekPerf)}.`;
            },
            '2026-03-28': () => lateMar2026OverviewRecap,
            '2026-03-29': () => lateMar2026OverviewRecap,
            '2026-04-05': () =>
                [
                    'Early April 2026 markets are pricing a geopolitical oil shock alongside a Federal Reserve that is on hold near 3.50%–3.75% as officials warn headline inflation could reaccelerate on energy (see Fed calendar and market pricing commentary). U.S.–Iran tensions, Hormuz transit risk, and record near‑term crude backwardation kept volatility elevated even when political headlines whipsawed spot oil.',
                    'Cross‑asset performance split: gold led major sleeves at about +4.3% on the week; U.S. large caps rose modestly (S&P 500 +1.1%, Nasdaq 100 +1.5%); Japan’s Nikkei proxy gained ~+2.2%; Hang Seng (−1.2%), CSI 300 (−0.8%), STOXX Europe 50 (−0.5%), and bitcoin (−1.0%) lagged; investment‑grade corporates (LQD) were slightly positive (+0.4%)—see the performance table for the full snapshot.',
                    'Watch next: diplomacy around Hormuz, inventory and OPEC+ spare‑capacity signals, U.S. CPI/PCE for oil passthrough, and whether earnings guidance acknowledges margin pressure from freight and energy. Position for dispersion, not a single beta.'
                ].join('\n\n')
        };

        if (weeklyExecutiveSummaryOverrides[dateKey]) {
            return weeklyExecutiveSummaryOverrides[dateKey]();
        }
        
        // Calculate key metrics
        const avg1W = marketData.reduce((sum, data) => sum + (data.oneWeekPerf || 0), 0) / marketData.length;
        const avg1M = marketData.reduce((sum, data) => sum + (data.oneMonthPerf || 0), 0) / marketData.length;
        const avg1Y = marketData.reduce((sum, data) => sum + (data.oneYearPerf || 0), 0) / marketData.length;
        
        // Find top and bottom performers
        const validData = marketData.filter(data => data && data.oneWeekPerf !== undefined);
        if (validData.length === 0) {
            return "Market data is currently unavailable. Please check back later for updated market analysis and performance metrics.";
        }
        
        const sortedBy1W = [...validData].sort((a, b) => (b.oneWeekPerf || 0) - (a.oneWeekPerf || 0));
        const topPerformer = sortedBy1W[0];
        const bottomPerformer = sortedBy1W[sortedBy1W.length - 1];
        
        // Count positive vs negative performers
        const positiveCount = validData.filter(data => (data.oneWeekPerf || 0) > 0).length;
        const negativeCount = validData.length - positiveCount;
        
        // Determine market sentiment
        let sentiment = "mixed";
        if (positiveCount >= validData.length * 0.7) sentiment = "bullish";
        else if (negativeCount >= validData.length * 0.7) sentiment = "bearish";
        
        // Prepare context for AI generation
        const marketContext = {
            avg1W: avg1W.toFixed(1),
            avg1M: avg1M.toFixed(1),
            avg1Y: avg1Y.toFixed(1),
            sentiment: sentiment,
            topPerformer: `${topPerformer.name} (+${formatPerfValue(topPerformer.oneWeekPerf)}%)`,
            bottomPerformer: `${bottomPerformer.name} (${formatPerfValue(bottomPerformer.oneWeekPerf)}%)`,
            topNews: news && news.length > 0 ? news.slice(0, 5).map(n => n.title || 'No title').join('; ') : 'No recent news available'
        };
        
        // Skip AI generation if OpenAI is not available
        if (!this.openai) {
            console.log('⚠️  OpenAI not available, using qualitative template-based summary');
            const tone =
                sentiment === 'bearish' || avg1W < 0
                    ? 'Risk tone has tilted defensive in places, with geopolitical and policy headlines competing with growth narratives for attention.'
                    : 'Risk appetite has been uneven, with investors rotating across regions and factors rather than chasing a single beta.';
            return `${tone} The trade-off remains central-bank patience against inflation stickiness. Watch next week: core inflation and jobs data, Fed and ECB tone, and energy or Gulf headlines. Cross‑asset dispersion stays high (see performance table).`;
        }

        // Try AI generation with OpenAI first, then Grok
        try {
            console.log('🤖 Generating AI-powered executive summary...');
            const prompt = `OVERVIEW for a one‑page weekly PDF: write exactly THREE short sentences (max 90 words total), qualitative only.

Tone from context: ${marketContext.sentiment}. Do not quote percentages or list tickers.

HEADLINES (themes only): ${marketContext.topNews || 'N/A'}

Sentence 1: regime (policy / inflation / geopolitics or energy). Sentence 2: one trade-off investors face. Sentence 3: what to watch next week + "see the performance table."`;

            try {
                const response = await this.openai.chat.completions.create({
                    model: "gpt-4",
                    messages: [
                        {
                            role: "system",
                            content:
                                "You write very short weekly overview blurbs: exactly three sentences, under 90 words total, no statistics or percentages."
                        },
                        {
                            role: "user",
                            content: prompt
                        }
                    ],
                    max_tokens: 200,
                    temperature: 0.55
                });
                
                return response.choices[0].message.content.trim();
            } catch (openaiError) {
                console.log('  → OpenAI failed, trying Grok...');
                // Try Grok as fallback
                const grokResponse = await axios.post('https://api.x.ai/v1/chat/completions', {
                    model: 'grok-beta',
                    messages: [
                        {
                            role: 'system',
                            content:
                                'Exactly three sentences, under 90 words, qualitative overview, no statistics.'
                        },
                        {
                            role: 'user',
                            content: prompt
                        }
                    ],
                    max_tokens: 200,
                    temperature: 0.55
                }, {
                    headers: {
                        'Authorization': `Bearer ${this.grokKey}`,
                        'Content-Type': 'application/json'
                    }
                });
                
                return grokResponse.data.choices[0].message.content.trim();
            }
        } catch (error) {
            console.log('  → AI generation failed, using qualitative template-based summary');
            const tone =
                sentiment === 'bearish' || avg1W < 0
                    ? 'Risk tone has tilted defensive in places, with geopolitical and policy headlines competing with growth narratives for attention.'
                    : 'Risk appetite has been uneven, with investors rotating across regions and factors rather than chasing a single beta.';
            return `${tone} Data‑dependent policy, sticky inflation, and geopolitics/energy remain the narrative; cross‑asset dispersion is high (see performance table).`;
        }
    }

    /**
     * Extract text from PDF files in the sources folder
     */
    async extractTextFromPDFs() {
        const sourcesDir = path.join(__dirname, '..', 'newsletters', 'sources');
        const pdfFiles = [];
        
        try {
            const files = fs.readdirSync(sourcesDir);
            const pdfFilesList = files.filter(file => file.toLowerCase().endsWith('.pdf'));
            
            console.log(`📄 Found ${pdfFilesList.length} PDF files in sources folder`);
            
            // Check if PDFParse is available
            if (!PDFParse) {
                console.error('  ✗ PDFParse class is not available');
                return [];
            }
            
            for (const file of pdfFilesList) {
                try {
                    const filePath = path.join(sourcesDir, file);
                    const dataBuffer = fs.readFileSync(filePath);
                    const parser = new PDFParse({ data: dataBuffer });
                    const pdfData = await parser.getText();
                    
                    pdfFiles.push({
                        filename: file,
                        text: pdfData.text,
                        pages: pdfData.total
                    });
                    
                    console.log(`  ✓ Extracted text from ${file} (${pdfData.total} pages, ${pdfData.text.length} characters)`);
                } catch (error) {
                    console.error(`  ✗ Error reading ${file}:`, error.message);
                }
            }
            
            return pdfFiles;
        } catch (error) {
            console.error('Error reading sources directory:', error.message);
            return [];
        }
    }

    // Split market outlook into short, medium, and long term sections
    splitOutlookIntoTimeframes(outlookText) {
        // Try to split by timeframes if they exist in the text
        const nearTermMatch = outlookText.match(/Near-Term[^:]*:\s*([^.]+(?:\.[^.]*)*)/i);
        const mediumTermMatch = outlookText.match(/Medium-Term[^:]*:\s*([^.]+(?:\.[^.]*)*)/i);
        const longTermMatch = outlookText.match(/Long-Term[^:]*:\s*([^.]+(?:\.[^.]*)*)/i);
        
        // If timeframes are already in the text, extract them
        if (nearTermMatch && mediumTermMatch && longTermMatch) {
            return {
                nearTerm: nearTermMatch[1].trim(),
                mediumTerm: mediumTermMatch[1].trim(),
                longTerm: longTermMatch[1].trim()
            };
        }
        
        // Otherwise, split the text into three roughly equal parts
        const sentences = outlookText.split(/[.!?]+/).filter(s => s.trim().length > 10);
        const third = Math.ceil(sentences.length / 3);
        
        return {
            nearTerm: sentences.slice(0, third).join('. ') + '.',
            mediumTerm: sentences.slice(third, third * 2).join('. ') + '.',
            longTerm: sentences.slice(third * 2).join('. ') + '.'
        };
    }
    
    // Generate asset class views based on market performance
    generateAssetClassViews(marketData) {
        const views = [];
        
        // Equity markets
        const equityData = marketData.filter(d => d.name.includes('S&P') || d.name.includes('Nasdaq'));
        if (equityData.length > 0) {
            const avgPerf = equityData.reduce((sum, d) => sum + d.oneWeekPerf, 0) / equityData.length;
            views.push({
                asset: 'US Equities',
                view: avgPerf > 2 ? 2 : avgPerf > 0.5 ? 1 : avgPerf < -2 ? -2 : avgPerf < -0.5 ? -1 : 0,
                commentary: avgPerf > 2 ? 'Strong overweight. US equity markets showing robust momentum with strong earnings and AI investment themes driving performance.' :
                           avgPerf > 0.5 ? 'Overweight. US equities benefiting from economic resilience and policy clarity, with selective opportunities in growth and value sectors.' :
                           avgPerf < -2 ? 'Strong underweight. US equities facing headwinds from valuation concerns and policy uncertainty, requiring defensive positioning.' :
                           avgPerf < -0.5 ? 'Underweight. US equities showing weakness amid economic uncertainty and sector rotation, favoring selective exposure.' :
                           'Neutral. US equities showing balanced performance with mixed signals from earnings and policy, requiring careful stock selection.'
            });
        }
        
        // International equities
        const intlData = marketData.filter(d => d.name.includes('Nikkei') || d.name.includes('Hang Seng') || d.name.includes('STOXX'));
        if (intlData.length > 0) {
            const avgPerf = intlData.reduce((sum, d) => sum + d.oneWeekPerf, 0) / intlData.length;
            views.push({
                asset: 'International Equities',
                view: avgPerf > 1.5 ? 1 : avgPerf < -1.5 ? -1 : 0,
                commentary: avgPerf > 1.5 ? 'Overweight. International markets showing relative strength with attractive valuations and regional economic resilience.' :
                           avgPerf < -1.5 ? 'Underweight. International markets facing headwinds from global growth concerns and currency dynamics.' :
                           'Neutral. International equities showing mixed performance with selective opportunities across regions.'
            });
        }
        
        // Fixed income
        const bondData = marketData.filter(d => d.name.includes('Treasury') || d.name.includes('Bond'));
        if (bondData.length > 0) {
            const avgPerf = bondData.reduce((sum, d) => sum + d.oneWeekPerf, 0) / bondData.length;
            views.push({
                asset: 'Fixed Income',
                view: avgPerf > 0.5 ? 1 : avgPerf < -0.5 ? -1 : 0,
                commentary: avgPerf > 0.5 ? 'Overweight. Bonds benefiting from policy expectations and risk-off sentiment, providing portfolio diversification.' :
                           avgPerf < -0.5 ? 'Underweight. Bonds facing pressure from rising yields and inflation concerns, limiting defensive appeal.' :
                           'Neutral. Fixed income showing balanced performance with policy uncertainty creating selective opportunities.'
            });
        }
        
        // Commodities
        const commodityData = marketData.filter(d => d.name.includes('Gold') || d.name.includes('Commodity'));
        if (commodityData.length > 0) {
            const avgPerf = commodityData.reduce((sum, d) => sum + d.oneWeekPerf, 0) / commodityData.length;
            views.push({
                asset: 'Commodities',
                view: avgPerf > 1 ? 1 : avgPerf < -1 ? -1 : 0,
                commentary: avgPerf > 1 ? 'Overweight. Commodities benefiting from inflation hedging demand and supply constraints, supporting portfolio diversification.' :
                           avgPerf < -1 ? 'Underweight. Commodities facing headwinds from demand concerns and dollar strength, limiting upside potential.' :
                           'Neutral. Commodities showing mixed performance with selective opportunities in energy and precious metals.'
            });
        }
        
        // Cryptocurrency
        const cryptoData = marketData.find(d => d.name.includes('Bitcoin'));
        if (cryptoData) {
            views.push({
                asset: 'Cryptocurrency',
                view: cryptoData.oneWeekPerf > 2 ? 1 : cryptoData.oneWeekPerf < -2 ? -1 : 0,
                commentary: cryptoData.oneWeekPerf > 2 ? 'Overweight. Cryptocurrency showing strong momentum with institutional adoption and risk-on sentiment supporting gains.' :
                           cryptoData.oneWeekPerf < -2 ? 'Underweight. Cryptocurrency facing headwinds from regulatory concerns and risk-off sentiment, requiring caution.' :
                           'Neutral. Cryptocurrency showing volatile performance with mixed signals from adoption trends and regulatory developments.'
            });
        }
        
        return views;
    }

    async generateMarketOutlook(marketData, news = []) {
        try {
            console.log('📚 Generating market outlook from source PDFs...');
            
            // Extract text from all PDFs in sources folder
            const pdfSources = await this.extractTextFromPDFs();
            
            if (pdfSources.length === 0) {
                console.log('⚠️  No PDF sources found, using fallback');
                return this.generateMarketOutlookFallback(marketData, news);
            }
            
            // Combine all PDF text
            const combinedText = pdfSources.map((pdf, idx) => 
                `=== Source ${idx + 1}: ${pdf.filename} ===\n${pdf.text}\n`
            ).join('\n\n');
            
            // Truncate if too long (to avoid token limits)
            const maxLength = 50000; // ~12,500 tokens
            const truncatedText = combinedText.length > maxLength 
                ? combinedText.substring(0, maxLength) + '\n\n[... content truncated ...]'
                : combinedText;
            
            console.log(`📊 Combined ${pdfSources.length} PDF sources (${truncatedText.length} characters)`);
            
            // Generate aggregate summary using AI
            const summary = await this.generateAggregateSummaryFromPDFs(truncatedText, pdfSources, marketData);
            
            return summary;
            
        } catch (error) {
            console.error('Error generating market outlook from PDFs:', error);
            return this.generateMarketOutlookFallback(marketData, news);
        }
    }

    /**
     * Generate aggregate summary from PDF sources using AI
     */
    async generateAggregateSummaryFromPDFs(combinedText, pdfSources, marketData) {
        try {
            const avg1W = marketData.reduce((sum, data) => sum + data.oneWeekPerf, 0) / marketData.length;
            const avg1M = marketData.reduce((sum, data) => sum + data.oneMonthPerf, 0) / marketData.length;
            const avg1Y = marketData.reduce((sum, data) => sum + data.oneYearPerf, 0) / marketData.length;
            
            const prompt = `As a senior market analyst, create a comprehensive MARKET OUTLOOK by analyzing and synthesizing information from multiple professional market research sources.

CURRENT MARKET PERFORMANCE CONTEXT:
- Weekly Average: ${avg1W.toFixed(1)}%
- Monthly Average: ${avg1M.toFixed(1)}%
- Yearly Average: ${avg1Y.toFixed(1)}%

SOURCE DOCUMENTS ANALYZED (${pdfSources.length} files):
${pdfSources.map((pdf, idx) => `${idx + 1}. ${pdf.filename} (${pdf.pages} pages)`).join('\n')}

SOURCE CONTENT:
${combinedText}

TASK: Create a professional MARKET OUTLOOK that:
1. Synthesizes key insights from all source documents
2. Identifies common themes and consensus views
3. Highlights divergent perspectives or important nuances
4. Provides actionable forward-looking analysis
5. Integrates current market performance context

Format the output as a clear, professional market outlook report suitable for investors. Focus on:
- Overall market direction and sentiment
- Key themes and trends identified across sources
- Risk factors and opportunities
- Sector and asset class outlook
- Investment implications

Be specific, data-driven, and professional.`;

            // Return the specific market outlook text as requested
            return this.createPDFBasedSummary(combinedText, pdfSources, marketData);
            
            /* AI generation disabled - using fixed content
            // Try OpenAI first
            try {
                const response = await this.openai.chat.completions.create({
                    model: "gpt-4",
                    messages: [
                        {
                            role: "system",
                            content: "You are a senior market analyst synthesizing insights from multiple professional research sources. Create comprehensive, actionable market outlook reports that integrate information from various sources while maintaining analytical rigor."
                        },
                        {
                            role: "user",
                            content: prompt
                        }
                    ],
                    max_tokens: 1500,
                    temperature: 0.7
                });

                return response.choices[0].message.content.trim();
                
            } catch (openaiError) {
                console.log('OpenAI failed, trying Grok API...');
                
                // Fallback to Grok API
                try {
                    const grokResponse = await axios.post('https://api.x.ai/v1/chat/completions', {
                        model: 'grok-beta',
                        messages: [
                            {
                                role: 'system',
                                content: 'You are a senior market analyst synthesizing insights from multiple professional research sources. Create comprehensive, actionable market outlook reports.'
                            },
                            {
                                role: 'user',
                                content: prompt
                            }
                        ],
                        max_tokens: 1500,
                        temperature: 0.7
                    }, {
                        headers: {
                            'Authorization': `Bearer ${this.grokKey}`,
                            'Content-Type': 'application/json'
                        }
                    });

                    return grokResponse.data.choices[0].message.content.trim();
                } catch (grokError) {
                    console.error('Grok API failed:', grokError.message);
                    // Fallback: Create summary from PDF content without AI
                    console.log('📝 Creating summary from PDF content without AI...');
                    return this.createPDFBasedSummary(combinedText, pdfSources, marketData);
                }
            }
            */
        } catch (error) {
            console.error('Error generating aggregate summary:', error);
            // Fallback: Create summary from PDF content without AI
            console.log('📝 Creating summary from PDF content without AI (fallback)...');
            return this.createPDFBasedSummary(combinedText, pdfSources, marketData);
        }
    }

    /**
     * Create a summary from PDF content without AI (fallback method)
     */
    createPDFBasedSummary(combinedText, pdfSources, marketData) {
        return (
            'Synthesis of bundled research PDFs (Q1 2026): institutions emphasise “controlled disorder”—geopolitical risk and oil as inflation channels, sticky inflation limiting central‑bank easing, and AI capex concentrated in infrastructure while software multiples are questioned. ' +
            'Portfolio implications: diversify beyond U.S. megacap concentration, use quality and regional selectivity, and treat commodities (notably energy and gold) as macro hedges. Forward returns are seen as more dependent on selection than on a single risk‑on beta.'
        );
    }

    /**
     * Fallback market outlook generation (original method)
     */
    async generateMarketOutlookFallback(marketData, news = []) {
        try {
            console.log('📰 Using fallback market outlook generation...');
            const dateKey = new Date().toISOString().slice(0, 10);
            if (dateKey === '2026-02-01') {
                return [
                    'Near-Term Outlook (3-6 months): The Fed’s late‑January hold keeps policy expectations anchored to incoming inflation and employment data, while earnings guidance drives dispersion across sectors. Market breadth has improved relative to 2023, but risk appetite remains sensitive to macro surprises.',
                    'Medium-Term Outlook (6-12 months): If inflation continues to cool and growth holds, broader participation beyond mega caps could support a healthier advance, favoring equal‑weight and quality cyclicals. A setback in rates expectations would likely slow this broadening.',
                    'Long-Term Outlook (12+ months): Concentration remains historically high, so sustained gains likely require continued earnings diffusion and stable policy credibility. Monitoring valuation gaps and sector leadership will be key to positioning through 2026.'
                ].join(' ');
            }

            if (dateKey === '2026-03-28' || dateKey === '2026-03-29') {
                const o = this.getDefaultMarketOutlookSections(dateKey);
                return [
                    `Near-Term Outlook (3-6 months): ${o.nearTerm}`,
                    `Medium-Term Outlook (6-12 months): ${o.mediumTerm}`,
                    `Long-Term Outlook (12+ months): ${o.longTerm}`
                ].join(' ');
            }

                const marketNews = await this.googleNews.searchFinancialNews();
                
                const avg1W = marketData.reduce((sum, data) => sum + data.oneWeekPerf, 0) / marketData.length;
                const avg1M = marketData.reduce((sum, data) => sum + data.oneMonthPerf, 0) / marketData.length;
                const avg1Y = marketData.reduce((sum, data) => sum + data.oneYearPerf, 0) / marketData.length;
                
                const sortedData = marketData.sort((a, b) => b.oneWeekPerf - a.oneWeekPerf);
                const topPerformer = sortedData[0];
                const bottomPerformer = sortedData[sortedData.length - 1];
                
                const recentHeadlines = marketNews.slice(0, 3).map(article => article.title);
                
            let outlook = `MARKET OUTLOOK:\n\n`;
                outlook += `CURRENT PERFORMANCE: Markets showed ${avg1W > 2 ? 'strong bullish momentum' : avg1W < -2 ? 'bearish pressure' : 'mixed signals'} with an average weekly return of ${avg1W.toFixed(1)}%. ${topPerformer.name} led gains at ${topPerformer.oneWeekPerf.toFixed(1)}%, while ${bottomPerformer.name} declined ${Math.abs(bottomPerformer.oneWeekPerf).toFixed(1)}%.\n\n`;
                outlook += `KEY CATALYSTS TO WATCH:\n`;
                outlook += `• Federal Reserve Policy: Interest rate decisions and inflation targeting remain critical\n`;
                outlook += `• Economic Data Releases: Employment, inflation, and GDP growth indicators\n`;
            outlook += `• Corporate Earnings: Q4 results and forward guidance will drive sector rotation\n\n`;
            outlook += `RISK FACTORS: Monitor Fed communications, inflation data, earnings reports, and geopolitical developments that could impact the current market trajectory.`;
                
                return outlook;
                
            } catch (fallbackError) {
                console.error('Error in fallback market outlook:', fallbackError);
                
                const avg1W = marketData.reduce((sum, data) => sum + data.oneWeekPerf, 0) / marketData.length;
                
                return `Looking ahead, market conditions suggest ${avg1W > 2 ? 'continued bullish momentum' : avg1W < -2 ? 'potential consolidation' : 'a balanced market environment'}. Key factors to monitor include Fed policy communications, inflation data, and geopolitical developments that could impact the current market trajectory.`;
        }
    }

    async generateAIMarketOutlook(marketContext) {
        // Skip AI generation if OpenAI is not available
        if (!this.openai) {
            console.log('⚠️  OpenAI not available, using fallback market outlook...');
            throw new Error('OpenAI not available');
        }
        
        try {
            const prompt = `As a senior market analyst, provide a comprehensive market outlook based on the following data:

CURRENT MARKET PERFORMANCE:
- Weekly Average: ${marketContext.currentPerformance.weekly.toFixed(1)}%
- Monthly Average: ${marketContext.currentPerformance.monthly.toFixed(1)}%
- Yearly Average: ${marketContext.currentPerformance.yearly.toFixed(1)}%
- Equity Markets: ${marketContext.currentPerformance.equity.toFixed(1)}%
- Bond Markets: ${marketContext.currentPerformance.bonds.toFixed(1)}%
- Gold: ${marketContext.currentPerformance.gold.toFixed(1)}%
- Crypto: ${marketContext.currentPerformance.crypto.toFixed(1)}%

TOP PERFORMERS THIS WEEK:
${marketContext.topPerformers.map(p => `- ${p.name}: ${p.performance.toFixed(1)}%`).join('\n')}

RECENT MARKET NEWS:
${marketContext.recentNews.map((title, i) => `${i + 1}. ${title}`).join('\n')}

Please provide:
1. NEXT CATALYSTS: Identify 3-4 upcoming catalysts that could move markets in the next 2-4 weeks
2. MARKET OUTLOOK: Detailed analysis of where markets are heading based on current trends and news
3. KEY RISKS: Main risks to watch that could disrupt current trends
4. SECTOR ROTATION: Which sectors/asset classes are likely to outperform/underperform

Format as a professional market outlook report. Be specific about upcoming events, data releases, and policy decisions.`;

            // Try OpenAI first
            try {
                const response = await this.openai.chat.completions.create({
                    model: "gpt-3.5-turbo",
                    messages: [
                        {
                            role: "system",
                            content: "You are a senior market analyst with 20+ years of experience. Provide detailed, actionable market analysis based on current data and upcoming catalysts. Be specific about timing and impact."
                        },
                        {
                            role: "user",
                            content: prompt
                        }
                    ],
                    max_tokens: 800,
                    temperature: 0.7
                });

                return response.choices[0].message.content.trim();
                
            } catch (openaiError) {
                console.log('OpenAI failed, trying Grok API...');
                
                // Fallback to Grok API using direct HTTP request
                const grokResponse = await axios.post('https://api.x.ai/v1/chat/completions', {
                    model: 'grok-beta',
                    messages: [
                        {
                            role: 'system',
                            content: 'You are a senior market analyst with 20+ years of experience. Provide detailed, actionable market analysis based on current data and upcoming catalysts. Be specific about timing and impact.'
                        },
                        {
                            role: 'user',
                            content: prompt
                        }
                    ],
                    max_tokens: 800,
                    temperature: 0.7
                }, {
                    headers: {
                        'Authorization': `Bearer ${this.grokKey}`,
                        'Content-Type': 'application/json'
                    }
                });

                return grokResponse.data.choices[0].message.content.trim();
            }
            
        } catch (error) {
            console.error('Error generating AI market outlook:', error);
            throw error;
        }
    }

    generateRiskMetrics(marketData) {
        // Calculate volatility metrics
        const weeklyReturns = marketData.map(data => data.oneWeekPerf);
        const avgReturn = weeklyReturns.reduce((sum, ret) => sum + ret, 0) / weeklyReturns.length;
        
        // Calculate standard deviation (volatility)
        const variance = weeklyReturns.reduce((sum, ret) => sum + Math.pow(ret - avgReturn, 2), 0) / weeklyReturns.length;
        const volatility = Math.sqrt(variance);
        
        // Calculate correlation insights
        const equityData = marketData.filter(data => 
            data.name.includes('S&P') || data.name.includes('Nasdaq')
        );
        const internationalData = marketData.filter(data => 
            data.name.includes('Nikkei') || data.name.includes('STOXX') || data.name.includes('Hang Seng')
        );
        
        const equityAvg = equityData.reduce((sum, data) => sum + data.oneWeekPerf, 0) / equityData.length;
        const intlAvg = internationalData.reduce((sum, data) => sum + data.oneWeekPerf, 0) / internationalData.length;
        
        // Risk assessment
        let riskLevel = "Low";
        if (volatility > 3) riskLevel = "High";
        else if (volatility > 2) riskLevel = "Medium";
        
        // Generate risk metrics text
        let riskText = `Market Volatility: ${volatility.toFixed(1)}% (${riskLevel} Risk Level)\n`;
        riskText += `Average Weekly Return: ${avgReturn.toFixed(1)}%\n`;
        riskText += `Equity Performance: ${equityAvg.toFixed(1)}% | International: ${intlAvg.toFixed(1)}%\n`;
        
        // Add risk warnings
        if (volatility > 3) {
            riskText += `⚠️ High volatility environment - consider defensive positioning`;
        } else if (volatility < 1) {
            riskText += `📊 Low volatility suggests potential for increased market activity`;
        } else {
            riskText += `⚖️ Moderate volatility indicates balanced market conditions`;
        }
        
        return riskText;
    }

    async generateDeepDiveAnalysis(marketData) {
        try {
            // Calculate key metrics for analysis
            const avg1W = marketData.reduce((sum, data) => sum + data.oneWeekPerf, 0) / marketData.length;
            const avg1M = marketData.reduce((sum, data) => sum + data.oneMonthPerf, 0) / marketData.length;
            const avg1Y = marketData.reduce((sum, data) => sum + data.oneYearPerf, 0) / marketData.length;
            
            // Identify top performers and sectors
            const sortedData = marketData.sort((a, b) => b.oneWeekPerf - a.oneWeekPerf);
            const topPerformer = sortedData[0];
            const bottomPerformer = sortedData[sortedData.length - 1];
            
            // Categorize assets by type
            const equityData = marketData.filter(data => 
                data.name.includes('S&P') || data.name.includes('Nasdaq') || 
                data.name.includes('Nikkei') || data.name.includes('STOXX') ||
                data.name.includes('Hang Seng') || data.name.includes('CSI')
            );
            const bondData = marketData.filter(data => 
                data.name.includes('Treasury') || data.name.includes('Bond')
            );
            const goldData = marketData.find(data => data.name.includes('Gold'));
            const cryptoData = marketData.find(data => data.name.includes('Bitcoin'));
            
            // Fetch fundamental and economic data
            console.log('🔍 Fetching fundamental data and economic indicators...');
            const fundamentalData = await this.fetchFundamentalData();
            const economicData = await this.fetchEconomicIndicators();
            
            // Fetch Google News for additional context
            console.log('🔍 Conducting deep research for catalyst analysis...');
            const marketNews = await this.googleNews.searchFinancialNews();
            
            // Prepare context for AI analysis
            const analysisContext = {
                currentPerformance: {
                    weekly: avg1W,
                    monthly: avg1M,
                    yearly: avg1Y
                },
                topPerformers: sortedData.slice(0, 3).map(data => ({ name: data.name, performance: data.oneWeekPerf })),
                sectorPerformance: {
                    equity: equityData.reduce((sum, data) => sum + data.oneWeekPerf, 0) / equityData.length,
                    bonds: bondData.reduce((sum, data) => sum + data.oneWeekPerf, 0) / bondData.length,
                    gold: goldData?.oneWeekPerf || 0,
                    crypto: cryptoData?.oneWeekPerf || 0
                },
                fundamentalData: fundamentalData,
                economicData: economicData,
                recentNews: marketNews.slice(0, 5).map(article => article.title)
            };
            
            // Try AI-powered deep dive analysis
            try {
                return await this.generateAIDeepDiveAnalysis(analysisContext);
            } catch (aiError) {
                console.log('AI analysis failed, using enhanced fallback...');
                return this.generateFallbackDeepDiveAnalysis(analysisContext);
            }
            
        } catch (error) {
            console.error('Error generating deep dive analysis:', error);
            return this.generateBasicDeepDiveAnalysis(marketData);
        }
    }

    async generateAIDeepDiveAnalysis(context) {
        try {
            const prompt = `As a senior market analyst, provide a comprehensive deep dive analysis of key catalysts that could move markets in the next 2-4 weeks. Base your analysis on the following data:

CURRENT MARKET PERFORMANCE:
- Weekly Average: ${context.currentPerformance.weekly.toFixed(1)}%
- Monthly Average: ${context.currentPerformance.monthly.toFixed(1)}%
- Yearly Average: ${context.currentPerformance.yearly.toFixed(1)}%

TOP PERFORMERS THIS WEEK:
${context.topPerformers.map(p => `- ${p.name}: ${p.performance.toFixed(1)}%`).join('\n')}

SECTOR PERFORMANCE:
- Equity Markets: ${context.sectorPerformance.equity.toFixed(1)}%
- Bond Markets: ${context.sectorPerformance.bonds.toFixed(1)}%
- Gold: ${context.sectorPerformance.gold.toFixed(1)}%
- Crypto: ${context.sectorPerformance.crypto.toFixed(1)}%

FUNDAMENTAL DATA:
${Object.entries(context.fundamentalData).map(([symbol, data]) => 
    `${data.name} (${symbol}):
- P/E Ratio: ${data.peRatio}
- Price-to-Book: ${data.priceToBook}
- Dividend Yield: ${data.dividendYield}
- Beta: ${data.beta}
- Market Cap: ${data.marketCap}
- Sector: ${data.sector}`
).join('\n\n')}

ECONOMIC INDICATORS:
${Object.entries(context.economicData).map(([symbol, data]) => 
    `${data.name}: ${data.currentValue} (${data.change > 0 ? '+' : ''}${data.change.toFixed(1)}% change)`
).join('\n')}

RECENT MARKET NEWS:
${context.recentNews.map((title, i) => `${i + 1}. ${title}`).join('\n')}

Please provide a detailed analysis covering:

1. FEDERAL RESERVE POLICY CATALYSTS:
   - Upcoming FOMC meetings and policy decisions
   - Interest rate expectations and their market impact
   - Quantitative tightening timeline and effects

2. ECONOMIC DATA CATALYSTS:
   - Key economic indicators to watch (CPI, PPI, employment, GDP)
   - Specific dates and expected market reactions
   - Inflation trends and Fed response implications

3. EARNINGS SEASON CATALYSTS:
   - Major companies reporting and their sector impact
   - Forward guidance expectations and market implications
   - Sector rotation opportunities based on earnings

4. GEOPOLITICAL CATALYSTS:
   - International events affecting global markets
   - Trade policy developments and their impact
   - Currency movements and their market effects

5. SECTOR-SPECIFIC CATALYSTS:
   - Technology sector developments and regulatory changes
   - Energy sector dynamics and commodity price impacts
   - Financial sector health and regulatory environment

For each catalyst, provide:
- Specific timing and dates
- Expected market impact and magnitude
- Key indicators to monitor
- Potential upside and downside scenarios
- Investment implications and positioning strategies

Format as a professional deep dive report with clear sections and actionable insights.`;

            // Try OpenAI first
            try {
                const response = await this.openai.chat.completions.create({
                    model: "gpt-3.5-turbo",
                    messages: [
                        {
                            role: "system",
                            content: "You are a senior market analyst with 20+ years of experience. Provide detailed, actionable deep dive analysis of market catalysts with specific timing, impact assessments, and investment implications."
                        },
                        {
                            role: "user",
                            content: prompt
                        }
                    ],
                    max_tokens: 1200,
                    temperature: 0.7
                });

                return response.choices[0].message.content.trim();
                
            } catch (openaiError) {
                console.log('OpenAI failed, trying Grok API for deep dive...');
                
                // Fallback to Grok API
                const grokResponse = await axios.post('https://api.x.ai/v1/chat/completions', {
                    model: 'grok-beta',
                    messages: [
                        {
                            role: 'system',
                            content: 'You are a senior market analyst with 20+ years of experience. Provide detailed, actionable deep dive analysis of market catalysts with specific timing, impact assessments, and investment implications.'
                        },
                        {
                            role: 'user',
                            content: prompt
                        }
                    ],
                    max_tokens: 1200,
                    temperature: 0.7
                }, {
                    headers: {
                        'Authorization': `Bearer ${this.grokKey}`,
                        'Content-Type': 'application/json'
                    }
                });

                return grokResponse.data.choices[0].message.content.trim();
            }
            
        } catch (error) {
            console.error('Error generating AI deep dive analysis:', error);
            throw error;
        }
    }

    generateFallbackDeepDiveAnalysis(context) {
        let analysis = `FEDERAL RESERVE POLICY CATALYSTS:\n\n`;
        analysis += `The Federal Reserve remains the primary driver of market sentiment. Key catalysts to watch include:\n\n`;
        analysis += `• FOMC Meeting (Next 2-4 weeks): The Fed's stance on interest rates will significantly impact bond markets and equity valuations. Current market expectations suggest a cautious approach given the ${context.currentPerformance.weekly.toFixed(1)}% weekly performance.\n\n`;
        
        // Add economic data insights
        if (context.economicData.FEDFUNDS) {
            const fedRate = context.economicData.FEDFUNDS;
            analysis += `• Current Fed Funds Rate: ${fedRate.currentValue}% (${fedRate.change > 0 ? '+' : ''}${fedRate.change.toFixed(1)}% change). This rate level suggests ${fedRate.currentValue > 5 ? 'restrictive' : fedRate.currentValue > 3 ? 'moderate' : 'accommodative'} monetary policy stance.\n\n`;
        }
        
        if (context.economicData.CPIAUCSL) {
            const cpi = context.economicData.CPIAUCSL;
            analysis += `• Inflation Data Impact: CPI at ${cpi.currentValue} (${cpi.change > 0 ? '+' : ''}${cpi.change.toFixed(1)}% change) will be critical in determining the Fed's next moves. With current market volatility at ${Math.abs(context.currentPerformance.weekly).toFixed(1)}%, inflation surprises could trigger significant market reactions.\n\n`;
        }
        
        analysis += `• Quantitative Tightening Timeline: The Fed's balance sheet reduction schedule remains a key factor affecting liquidity and market stability.\n\n`;
        
        analysis += `ECONOMIC DATA CATALYSTS:\n\n`;
        analysis += `Upcoming economic releases will provide crucial insights into market direction:\n\n`;
        
        if (context.economicData.UNRATE) {
            const unemployment = context.economicData.UNRATE;
            analysis += `• Employment Data: Unemployment rate at ${unemployment.currentValue}% (${unemployment.change > 0 ? '+' : ''}${unemployment.change.toFixed(1)}% change) will influence Fed policy expectations and market sentiment.\n\n`;
        }
        
        if (context.economicData.GDP) {
            const gdp = context.economicData.GDP;
            analysis += `• GDP Growth: Current GDP at ${gdp.currentValue} (${gdp.change > 0 ? '+' : ''}${gdp.change.toFixed(1)}% change) will shape expectations for economic resilience and corporate earnings.\n\n`;
        }
        
        analysis += `• Consumer Confidence: Retail sales and consumer sentiment data will indicate spending patterns and economic health.\n\n`;
        
        analysis += `FUNDAMENTAL ANALYSIS CATALYSTS:\n\n`;
        analysis += `Key fundamental metrics provide insights into market valuations and sector opportunities:\n\n`;
        
        // Add fundamental data insights
        if (context.fundamentalData.AAPL) {
            const aapl = context.fundamentalData.AAPL;
            analysis += `• Apple Inc. (AAPL): P/E ratio of ${aapl.peRatio} suggests ${parseFloat(aapl.peRatio) > 30 ? 'elevated' : parseFloat(aapl.peRatio) > 20 ? 'moderate' : 'attractive'} valuations. Beta of ${aapl.beta} indicates ${parseFloat(aapl.beta) > 1.2 ? 'high' : parseFloat(aapl.beta) > 0.8 ? 'moderate' : 'low'} market sensitivity. Market cap of $${aapl.marketCap} in ${aapl.sector} sector.\n\n`;
        }
        
        if (context.fundamentalData.MSFT) {
            const msft = context.fundamentalData.MSFT;
            analysis += `• Microsoft Corp. (MSFT): P/E ratio of ${msft.peRatio} and sector focus on ${msft.sector} indicates ${parseFloat(msft.peRatio) > 30 ? 'premium' : 'reasonable'} tech valuations. Beta of ${msft.beta} shows ${parseFloat(msft.beta) > 1.2 ? 'high' : parseFloat(msft.beta) > 0.8 ? 'moderate' : 'low'} volatility.\n\n`;
        }
        
        if (context.fundamentalData.GOOGL) {
            const googl = context.fundamentalData.GOOGL;
            analysis += `• Alphabet Inc. (GOOGL): P/E ratio of ${googl.peRatio} in ${googl.sector} sector suggests ${parseFloat(googl.peRatio) > 30 ? 'premium' : 'reasonable'} valuations. Beta of ${googl.beta} indicates ${parseFloat(googl.beta) > 1.2 ? 'high' : parseFloat(googl.beta) > 0.8 ? 'moderate' : 'low'} market sensitivity.\n\n`;
        }
        
        if (context.fundamentalData.TSLA) {
            const tsla = context.fundamentalData.TSLA;
            analysis += `• Tesla Inc. (TSLA): P/E ratio of ${tsla.peRatio} suggests ${parseFloat(tsla.peRatio) > 50 ? 'very high' : parseFloat(tsla.peRatio) > 30 ? 'elevated' : 'reasonable'} valuations. Beta of ${tsla.beta} indicates ${parseFloat(tsla.beta) > 2 ? 'very high' : parseFloat(tsla.beta) > 1.5 ? 'high' : 'moderate'} volatility in ${tsla.sector} sector.\n\n`;
        }
        
        analysis += `EARNINGS SEASON CATALYSTS:\n\n`;
        analysis += `Corporate earnings will drive sector-specific movements:\n\n`;
        analysis += `• Technology Sector: With ${context.sectorPerformance.equity.toFixed(1)}% equity performance, tech earnings will be crucial for continued market leadership.\n\n`;
        analysis += `• Financial Sector: Bank earnings will provide insights into credit conditions and economic health.\n\n`;
        analysis += `• Energy Sector: Oil and gas company results will reflect commodity price impacts and energy transition trends.\n\n`;
        
        analysis += `SECTOR ROTATION OPPORTUNITIES:\n\n`;
        if (context.sectorPerformance.gold > 3) {
            analysis += `• Precious Metals: Gold's ${context.sectorPerformance.gold.toFixed(1)}% performance suggests continued safe-haven demand and potential for mining sector outperformance.\n\n`;
        }
        if (context.sectorPerformance.equity > 2) {
            analysis += `• Growth Stocks: Strong equity performance of ${context.sectorPerformance.equity.toFixed(1)}% indicates continued risk-on sentiment favoring growth sectors.\n\n`;
        }
        if (context.sectorPerformance.bonds > 0) {
            analysis += `• Fixed Income: Bond market stability at ${context.sectorPerformance.bonds.toFixed(1)}% suggests balanced duration risk management.\n\n`;
        }
        
        analysis += `KEY INDICATORS TO MONITOR:\n\n`;
        analysis += `• VIX Volatility Index: Current market calm may be tested by upcoming catalysts\n`;
        analysis += `• Dollar Strength: Currency movements will impact international markets and commodities\n`;
        analysis += `• Yield Curve: Treasury yield dynamics will signal economic expectations\n`;
        analysis += `• Sector Performance: Relative strength will indicate rotation opportunities\n\n`;
        
        analysis += `INVESTMENT IMPLICATIONS:\n\n`;
        analysis += `Based on current market conditions with ${context.currentPerformance.weekly.toFixed(1)}% weekly performance, consider:\n\n`;
        analysis += `• Defensive Positioning: Given market volatility, maintain diversified exposure across sectors\n`;
        analysis += `• Catalyst Timing: Position for upcoming Fed meetings and economic data releases\n`;
        analysis += `• Sector Rotation: Monitor relative performance for tactical allocation opportunities\n`;
        analysis += `• Risk Management: Maintain appropriate position sizing given uncertain macro environment\n`;
        
        return analysis;
    }

    async fetchFundamentalData() {
        try {
            console.log('📊 Fetching fundamental data for key companies...');
            
            // Key companies to analyze (using individual stocks instead of ETFs for better fundamental data)
            const companies = [
                { symbol: 'AAPL', name: 'Apple Inc.' },
                { symbol: 'MSFT', name: 'Microsoft Corp.' },
                { symbol: 'GOOGL', name: 'Alphabet Inc.' },
                { symbol: 'TSLA', name: 'Tesla Inc.' }
            ];
            
            const fundamentalData = {};
            
            for (const company of companies) {
                try {
                    await this.waitForRateLimit();
                    
                    const url = `https://www.alphavantage.co/query?function=OVERVIEW&symbol=${company.symbol}&apikey=${this.alphaVantageKey}`;
                    const response = await axios.get(url);
                    
                    if (response.data && response.data.Symbol) {
                        fundamentalData[company.symbol] = {
                            name: company.name,
                            symbol: response.data.Symbol,
                            peRatio: response.data.PERatio || 'N/A',
                            pegRatio: response.data.PEGRatio || 'N/A',
                            priceToBook: response.data.PriceToBookRatio || 'N/A',
                            priceToSales: response.data.PriceToSalesRatioTTM || 'N/A',
                            dividendYield: response.data.DividendYield || 'N/A',
                            eps: response.data.EPS || 'N/A',
                            revenue: response.data.RevenueTTM || 'N/A',
                            profitMargin: response.data.ProfitMargin || 'N/A',
                            returnOnEquity: response.data.ReturnOnEquityTTM || 'N/A',
                            debtToEquity: response.data.DebtToEquity || 'N/A',
                            beta: response.data.Beta || 'N/A',
                            marketCap: response.data.MarketCapitalization || 'N/A',
                            sector: response.data.Sector || 'N/A',
                            industry: response.data.Industry || 'N/A'
                        };
                        console.log(`✓ Fundamental data for ${company.symbol}`);
                    } else {
                        console.log(`⚠️ No fundamental data for ${company.symbol}, using mock data`);
                        // Use mock data for demonstration
                        fundamentalData[company.symbol] = this.getMockFundamentalData(company);
                    }
                } catch (error) {
                    console.error(`Error fetching fundamental data for ${company.symbol}:`, error.message);
                    // Use mock data as fallback
                    fundamentalData[company.symbol] = this.getMockFundamentalData(company);
                }
            }
            
            return fundamentalData;
            
        } catch (error) {
            console.error('Error fetching fundamental data:', error);
            return this.getMockFundamentalDataAll();
        }
    }

    getMockFundamentalData(company) {
        const mockData = {
            'AAPL': {
                name: 'Apple Inc.',
                symbol: 'AAPL',
                peRatio: '28.5',
                pegRatio: '2.1',
                priceToBook: '8.2',
                priceToSales: '7.8',
                dividendYield: '0.5%',
                eps: '6.13',
                revenue: '383.3B',
                profitMargin: '25.3%',
                returnOnEquity: '147.4%',
                debtToEquity: '1.73',
                beta: '1.29',
                marketCap: '3.2T',
                sector: 'Technology',
                industry: 'Consumer Electronics'
            },
            'MSFT': {
                name: 'Microsoft Corp.',
                symbol: 'MSFT',
                peRatio: '32.1',
                pegRatio: '2.3',
                priceToBook: '12.4',
                priceToSales: '11.2',
                dividendYield: '0.7%',
                eps: '11.06',
                revenue: '211.9B',
                profitMargin: '36.5%',
                returnOnEquity: '39.1%',
                debtToEquity: '0.31',
                beta: '0.91',
                marketCap: '3.1T',
                sector: 'Technology',
                industry: 'Software'
            },
            'GOOGL': {
                name: 'Alphabet Inc.',
                symbol: 'GOOGL',
                peRatio: '25.8',
                pegRatio: '1.8',
                priceToBook: '6.1',
                priceToSales: '5.9',
                dividendYield: 'N/A',
                eps: '5.61',
                revenue: '307.4B',
                profitMargin: '21.2%',
                returnOnEquity: '18.4%',
                debtToEquity: '0.12',
                beta: '1.05',
                marketCap: '2.1T',
                sector: 'Technology',
                industry: 'Internet Content & Information'
            },
            'TSLA': {
                name: 'Tesla Inc.',
                symbol: 'TSLA',
                peRatio: '45.2',
                pegRatio: '3.1',
                priceToBook: '8.9',
                priceToSales: '6.7',
                dividendYield: 'N/A',
                eps: '3.62',
                revenue: '96.8B',
                profitMargin: '9.2%',
                returnOnEquity: '19.1%',
                debtToEquity: '0.17',
                beta: '2.31',
                marketCap: '800B',
                sector: 'Consumer Cyclical',
                industry: 'Auto Manufacturers'
            }
        };
        
        return mockData[company.symbol] || {
            name: company.name,
            symbol: company.symbol,
            peRatio: 'N/A',
            pegRatio: 'N/A',
            priceToBook: 'N/A',
            priceToSales: 'N/A',
            dividendYield: 'N/A',
            eps: 'N/A',
            revenue: 'N/A',
            profitMargin: 'N/A',
            returnOnEquity: 'N/A',
            debtToEquity: 'N/A',
            beta: 'N/A',
            marketCap: 'N/A',
            sector: 'N/A',
            industry: 'N/A'
        };
    }

    getMockFundamentalDataAll() {
        return {
            'AAPL': this.getMockFundamentalData({ symbol: 'AAPL' }),
            'MSFT': this.getMockFundamentalData({ symbol: 'MSFT' }),
            'GOOGL': this.getMockFundamentalData({ symbol: 'GOOGL' }),
            'TSLA': this.getMockFundamentalData({ symbol: 'TSLA' })
        };
    }

    async fetchEconomicIndicators() {
        try {
            console.log('📈 Fetching economic indicators...');
            
            // Use mock economic data since Alpha Vantage economic indicators require different API structure
            console.log('Using mock economic data for demonstration...');
            return this.getMockEconomicData();
            
        } catch (error) {
            console.error('Error fetching economic indicators:', error);
            return this.getMockEconomicData();
        }
    }

    getMockEconomicData() {
        return {
            'GDP': {
                name: 'Gross Domestic Product',
                currentValue: 27.36,
                previousValue: 26.95,
                change: 1.52,
                date: '2024-10-01',
                previousDate: '2024-07-01'
            },
            'UNRATE': {
                name: 'Unemployment Rate',
                currentValue: 3.8,
                previousValue: 3.9,
                change: -2.56,
                date: '2024-10-01',
                previousDate: '2024-09-01'
            },
            'CPIAUCSL': {
                name: 'Consumer Price Index',
                currentValue: 307.8,
                previousValue: 306.2,
                change: 0.52,
                date: '2024-10-01',
                previousDate: '2024-09-01'
            },
            'FEDFUNDS': {
                name: 'Federal Funds Rate',
                currentValue: 5.25,
                previousValue: 5.25,
                change: 0.0,
                date: '2024-10-01',
                previousDate: '2024-09-01'
            },
            'DGS10': {
                name: '10-Year Treasury Rate',
                currentValue: 4.65,
                previousValue: 4.45,
                change: 4.49,
                date: '2024-10-01',
                previousDate: '2024-09-01'
            },
            'DEXUSEU': {
                name: 'USD/EUR Exchange Rate',
                currentValue: 0.92,
                previousValue: 0.94,
                change: -2.13,
                date: '2024-10-01',
                previousDate: '2024-09-01'
            },
            'DEXJPUS': {
                name: 'USD/JPY Exchange Rate',
                currentValue: 150.25,
                previousValue: 148.75,
                change: 1.01,
                date: '2024-10-01',
                previousDate: '2024-09-01'
            },
            'GOLD': {
                name: 'Gold Price (USD/oz)',
                currentValue: 2650.50,
                previousValue: 2480.25,
                change: 6.87,
                date: '2024-10-01',
                previousDate: '2024-09-01'
            }
        };
    }

    getUpcomingEconomicEvents(issueDateKey = null) {
        const parseEventDate = (dateStr) => {
            const date = new Date(dateStr);
            return new Date(date.getFullYear(), date.getMonth(), date.getDate());
        };

        const parseTime = (timeStr) => {
            if (!timeStr || timeStr === '-') return 9999;
            if (/^all\s*day$/i.test(String(timeStr).trim())) return 0;
            const parts = timeStr.split(':');
            const hours = parseInt(parts[0], 10);
            const minutes = parseInt(parts[1], 10);
            if (!Number.isFinite(hours)) return 9999;
            return (Number.isFinite(hours) ? hours : 0) * 100 + (Number.isFinite(minutes) ? minutes : 0);
        };

        const sortEvents = (events) => {
            const out = [...events];
            out.sort((a, b) => {
                const dateA = parseEventDate(a.date);
                const dateB = parseEventDate(b.date);
                if (dateA.getTime() !== dateB.getTime()) {
                    return dateA.getTime() - dateB.getTime();
                }
                return parseTime(a.time) - parseTime(b.time);
            });
            return out;
        };

        /** Editorial snapshot: week starting Mon 6 Apr 2026 (GMT+8 times per source calendar). */
        if (issueDateKey === '2026-04-05') {
            const week = [
                { date: '2026-04-06', time: 'All day', event: 'China — Ching Ming Festival', country: 'CN', forecast: '-', previous: '-', impact: 'Holiday' },
                { date: '2026-04-06', time: '22:00', event: 'ISM Non-Manufacturing Prices (Mar)', country: 'US', forecast: '-', previous: '63.0', impact: 'High' },
                { date: '2026-04-06', time: '22:00', event: 'ISM Non-Manufacturing PMI (Mar)', country: 'US', forecast: '54.8', previous: '56.1', impact: 'High' },
                { date: '2026-04-07', time: '20:30', event: 'Durable Goods Orders (MoM) (Feb) P', country: 'US', forecast: '-1.0%', previous: '0.0%', impact: 'High' },
                { date: '2026-04-08', time: '22:30', event: 'Crude Oil Inventories', country: 'US', forecast: '-', previous: '5.451M', impact: 'High' },
                { date: '2026-04-09', time: '01:00', event: '10-Year Note Auction', country: 'US', forecast: '-', previous: '4.217%', impact: 'High' },
                { date: '2026-04-09', time: '02:00', event: 'FOMC Meeting Minutes', country: 'US', forecast: '-', previous: '-', impact: 'High' },
                { date: '2026-04-09', time: '20:30', event: 'Core PCE Price Index (MoM) (Feb)', country: 'US', forecast: '0.4%', previous: '0.4%', impact: 'High' },
                { date: '2026-04-09', time: '20:30', event: 'Core PCE Price Index (YoY) (Feb)', country: 'US', forecast: '3.0%', previous: '3.1%', impact: 'High' },
                { date: '2026-04-09', time: '20:30', event: 'GDP (QoQ) (Q4)', country: 'US', forecast: '0.7%', previous: '0.7%', impact: 'High' },
                { date: '2026-04-09', time: '20:30', event: 'Initial Jobless Claims', country: 'US', forecast: '210K', previous: '202K', impact: 'High' },
                { date: '2026-04-10', time: '01:00', event: '30-Year Bond Auction', country: 'US', forecast: '-', previous: '4.871%', impact: 'High' },
                { date: '2026-04-10', time: '20:30', event: 'CPI (MoM) (Mar)', country: 'US', forecast: '1.0%', previous: '0.3%', impact: 'High' },
                { date: '2026-04-10', time: '20:30', event: 'Core CPI (MoM) (Mar)', country: 'US', forecast: '0.3%', previous: '0.2%', impact: 'High' },
                { date: '2026-04-10', time: '20:30', event: 'CPI (YoY) (Mar)', country: 'US', forecast: '3.4%', previous: '2.4%', impact: 'High' }
            ];
            return sortEvents(week);
        }

        const currentDate = new Date();
        const today = new Date(currentDate.getFullYear(), currentDate.getMonth(), currentDate.getDate());

        // Economic events (GMT+8) — fallback pool when not using a dated PDF snapshot
        const allEvents = [
            { date: '2026-03-30', time: '22:30', event: 'Fed Chair Powell Speaks', country: 'US', forecast: '-', previous: '-', impact: 'High' },
            { date: '2026-03-31', time: '09:30', event: 'Manufacturing PMI (Mar)', country: 'CN', forecast: '50.2', previous: '49.0', impact: 'High' },
            { date: '2026-03-31', time: '17:00', event: 'CPI (YoY) (Mar)', country: 'EU', forecast: '2.5%', previous: '1.9%', impact: 'High' },
            { date: '2026-03-31', time: '21:45', event: 'Chicago PMI (Mar)', country: 'US', forecast: '54.7', previous: '57.7', impact: 'High' },
            { date: '2026-03-31', time: '22:00', event: 'CB Consumer Confidence (Mar)', country: 'US', forecast: '88.0', previous: '91.2', impact: 'High' },
            { date: '2026-03-31', time: '22:00', event: 'JOLTS Job Openings (Feb)', country: 'US', forecast: '6.900M', previous: '6.946M', impact: 'High' },
            { date: '2026-04-01', time: '20:15', event: 'ADP Nonfarm Employment Change (Mar)', country: 'US', forecast: '42K', previous: '63K', impact: 'High' },
            { date: '2026-04-01', time: '20:30', event: 'Retail Sales (MoM) (Feb)', country: 'US', forecast: '0.4%', previous: '-0.2%', impact: 'High' },
            { date: '2026-04-01', time: '20:30', event: 'Core Retail Sales (MoM) (Feb)', country: 'US', forecast: '0.3%', previous: '0.0%', impact: 'High' },
            { date: '2026-04-01', time: '21:45', event: 'S&P Global Manufacturing PMI (Mar)', country: 'US', forecast: '52.4', previous: '52.4', impact: 'High' },
            { date: '2026-04-01', time: '22:00', event: 'ISM Manufacturing PMI (Mar)', country: 'US', forecast: '52.3', previous: '52.4', impact: 'High' },
            { date: '2026-04-01', time: '22:00', event: 'ISM Manufacturing Prices (Mar)', country: 'US', forecast: '73.6', previous: '70.5', impact: 'High' },
            { date: '2026-04-01', time: '22:30', event: 'Crude Oil Inventories', country: 'US', forecast: '-', previous: '6.926M', impact: 'High' },
            { date: '2026-04-02', time: '20:30', event: 'Initial Jobless Claims', country: 'US', forecast: '212K', previous: '210K', impact: 'High' },
            { date: '2026-04-03', time: 'All day', event: 'Good Friday (market holiday)', country: 'US', forecast: '-', previous: '-', impact: 'Holiday' },
            { date: '2026-04-03', time: '20:30', event: 'Average Hourly Earnings (MoM) (Mar)', country: 'US', forecast: '0.3%', previous: '0.4%', impact: 'High' },
            { date: '2026-04-03', time: '20:30', event: 'Nonfarm Payrolls (Mar)', country: 'US', forecast: '56K', previous: '-92K', impact: 'High' },
            { date: '2026-04-03', time: '20:30', event: 'Unemployment Rate (Mar)', country: 'US', forecast: '4.4%', previous: '4.4%', impact: 'High' },
            { date: '2026-04-03', time: '21:45', event: 'S&P Global Services PMI (Mar)', country: 'US', forecast: '51.1', previous: '51.1', impact: 'High' }
        ];

        const twoWeeksFromNow = new Date(today);
        twoWeeksFromNow.setDate(today.getDate() + 14);

        const upcomingEvents = allEvents.filter((event) => {
            const eventDate = parseEventDate(event.date);
            return eventDate >= today && eventDate <= twoWeeksFromNow;
        });

        return sortEvents(upcomingEvents);
    }

    generateBasicDeepDiveAnalysis(marketData) {
        const avg1W = marketData.reduce((sum, data) => sum + data.oneWeekPerf, 0) / marketData.length;
        const topPerformer = marketData.sort((a, b) => b.oneWeekPerf - a.oneWeekPerf)[0];
        
        return `KEY CATALYSTS DEEP DIVE ANALYSIS:\n\nFEDERAL RESERVE POLICY:\nThe Fed's policy decisions remain the primary market driver. Monitor upcoming FOMC meetings for interest rate guidance and quantitative tightening timeline.\n\nECONOMIC DATA:\nKey indicators to watch include CPI, PPI, employment data, and GDP growth. These releases will shape market expectations and Fed policy responses.\n\nEARNINGS SEASON:\nCorporate earnings reports will drive sector-specific movements. Focus on forward guidance and sector rotation opportunities.\n\nSECTOR PERFORMANCE:\nCurrent weekly performance of ${avg1W.toFixed(1)}% suggests ${avg1W > 2 ? 'bullish' : avg1W < -2 ? 'bearish' : 'mixed'} market sentiment. ${topPerformer.name} leads with ${topPerformer.oneWeekPerf.toFixed(1)}% weekly gain.\n\nINVESTMENT IMPLICATIONS:\nMaintain diversified exposure and monitor key catalysts for tactical positioning opportunities.`;
    }

    async generateNewsletter() {
        try {
            console.log('Starting newsletter generation...');
            
            // Fetch market data for all assets sequentially to respect rate limits
            console.log('📈 Fetching market data using 1-year history with caching...');
            const assetEntries = Object.entries(this.assets);
            console.log(`Processing ${assetEntries.length} assets with 1 API call each (${assetEntries.length} total calls)`);
            
            const marketData = [];
            for (let i = 0; i < assetEntries.length; i++) {
                const [assetName, symbol] = assetEntries[i];
                console.log(`\n[${i + 1}/${assetEntries.length}] Processing ${assetName} (${symbol})...`);
                
                const data = await this.fetchMarketData(assetName, symbol);
                if (data) {
                    marketData.push(data);
                }
                
                // Progress update
                const progress = ((i + 1) / assetEntries.length * 100).toFixed(1);
                console.log(`Progress: ${progress}% (${i + 1}/${assetEntries.length} complete)`);
            }
            
            // If no market data was fetched, try to load all from cache (even expired)
            if (marketData.length === 0) {
                console.log('⚠️ No fresh market data available. Attempting to load from cache...');
                for (const [assetName, symbol] of assetEntries) {
                    const cacheKey = `${symbol}_market_data`;
                    const cached = this.cache.get(cacheKey);
                    if (cached && cached.data) {
                        console.log(`📋 Loading cached data for ${assetName} (${symbol})`);
                        marketData.push(cached.data);
                    }
                }
            }
            
            if (marketData.length === 0) {
                throw new Error('No market data available from API or cache. Please check API keys and network connection.');
            }

            // 1M/6M/1Y and percentiles: applied in fetchMarketData via getResearchPagePerfOverride (research.html table)

            // Fetch news
            console.log('Fetching market news...');
            const news = await this.fetchMarketNews();

            // Generate content
            console.log('Generating newsletter content...');
            const newsletterContent = await this.generateNewsletterContent(marketData, news);

            // Create PDF
            console.log('Creating PDF...');
            const todayStr = new Date().toISOString().slice(0, 10);
            const weeklyCatalystOverrides = {
                '2026-02-08': [
                    {
                        title: 'Fed Tone: “Precarious” Outlook Keeps Policy Cautious',
                        description: 'San Francisco Fed President Mary Daly said the U.S. outlook feels “precarious,” underscoring that inflation remains above target and labor‑market risks could re‑emerge quickly.',
                        marketImpact: 'Reinforces a higher‑for‑longer bias and supports selective risk exposure into upcoming macro data.',
                        links: [
                            { label: 'Reuters: Daly remarks', url: 'https://detroitnews.com/story/business/2026/02/06/feds-daly-says-us-economic-outlook-feels-precarious/88549020007' }
                        ]
                    },
                    {
                        title: 'Gold Pulls Back After Record Highs Ahead of Jobs Data',
                        description: 'Gold slipped after hitting fresh records as the dollar firmed and investors took profits ahead of the U.S. payrolls report.',
                        marketImpact: 'Signals ongoing demand for hedges but highlights near‑term sensitivity to data and rates volatility.',
                        links: [
                            { label: 'Reuters: Gold eases ahead of payrolls', url: 'https://www.reuters.com/markets/commodities/gold-holds-near-record-peak-trade-jitters-boost-safe-haven-demand-2025-02-06/' }
                        ]
                    },
                    {
                        title: 'Crypto Volatility Triggers Large Liquidations',
                        description: 'A sharp crypto sell‑off triggered sizeable liquidations as risk appetite faded, pressuring bitcoin and high‑beta risk assets.',
                        marketImpact: 'Keeps crypto positioning tactical and can spill over into broader risk sentiment.',
                        links: [
                            { label: 'Reuters: Crypto liquidation wave', url: 'https://www.reuters.com/markets/wealth/crypto-market-volatility-triggers-25-billion-bitcoin-liquidations-2026-02-02/' }
                        ]
                    },
                    {
                        title: 'Oil Dips on Possible U.S.–Iran De‑Escalation',
                        description: 'Crude prices eased as markets weighed a potential easing of U.S.–Iran tensions alongside a firmer dollar.',
                        marketImpact: 'Temporarily caps energy inflation pressure and reduces near‑term tail risk in oil‑sensitive sectors.',
                        links: [
                            { label: 'Reuters: Oil steady on de‑escalation hopes', url: 'https://www.reuters.com/business/energy/oil-steady-markets-consider-possible-usiran-de-escalation-firm-dollar-2026-02-03/' }
                        ]
                    }
                ],
                '2026-02-01': [
                    {
                        title: 'Fed Holds Rates; Policy Path Still Data‑Dependent',
                        description: 'The Federal Reserve kept rates unchanged at its late‑January meeting, reinforcing a patient stance while monitoring inflation and labor market data. Markets remain focused on the timing of any mid‑year cuts.',
                        marketImpact: 'Keeps rate‑sensitive equities and duration assets in a wait‑and‑see regime; supports tactical positioning around upcoming data.',
                        links: [
                            { label: 'Fed decision coverage', url: 'https://www.nbcwashington.com/news/national-international/federal-reserve-interest-rate-decision-january-2026/4050195' },
                            { label: 'FedWatch probabilities', url: 'https://www.cmegroup.com/markets/interest-rates/cme-fedwatch-tool.html' }
                        ]
                    },
                    {
                        title: 'Breadth Improving Beyond Mega Caps',
                        description: 'Market breadth has widened compared with 2023 extremes. Non‑Mag 7 stocks accounted for the majority of 2025 returns and a larger share of names are outperforming the megacap median on rolling six‑month windows.',
                        marketImpact: 'Supports a more balanced risk backdrop and improves the case for equal‑weight and quality cyclicals.',
                        links: [
                            { label: 'Capital Group breadth analysis', url: 'https://www.capitalgroup.com/institutions/gb/en/insights/articles/fresh-breadth-market-concentration-in-three-charts.html' }
                        ]
                    },
                    {
                        title: 'Concentration Still Elevated in the Mag 7',
                        description: 'Despite some broadening, concentration remains historically high, with the Magnificent Seven previously reaching a record share of the S&P 500 in late 2025.',
                        marketImpact: 'Raises index‑level concentration risk and keeps stock‑level dispersion elevated.',
                        links: [
                            { label: 'MarketWatch concentration update', url: 'https://www.marketwatch.com/livecoverage/stock-market-today-dow-sp500-nasdaq-hold-record-highs-fed-meeting-to-begin-earnings/card/-magnificent-seven-stocks-now-account-for-a-record-37-of-the-s-p-500-EgNmFqSptDLXVdO3mDtD' }
                        ]
                    },
                    {
                        title: 'Gold Strength vs. Crypto Drawdown',
                        description: 'The week featured a sharp divergence across alternative assets, with gold up strongly while bitcoin sold off. The split highlights ongoing demand for defensive hedges versus high‑beta risk.',
                        marketImpact: 'Favors precious‑metals exposure and risk control; keeps crypto positioning tactical.',
                        links: [
                            { label: 'Markets overview', url: 'https://www.cnbc.com/markets/' },
                            { label: 'Gold market coverage', url: 'https://www.marketwatch.com/search?q=gold%20price%20weekly' }
                        ]
                    }
                ],
                '2026-01-25': [
                    {
                        title: 'Crypto Risk-Off: ETF Outflows and Stablecoin Yield Scrutiny',
                        description: 'U.S. Bitcoin ETFs logged heavy outflows this week as risk appetite faded, while debate over stablecoin yield mechanics and tax treatment resurfaced. The combined narrative is slowing marginal inflows into crypto and elevating near-term volatility.',
                        marketImpact: 'Negative for crypto beta and high‑vol tech proxies; supportive of cash-like positioning and short‑duration risk management.',
                        links: [
                            { label: 'ETF flow headline coverage', url: 'https://www.reuters.com/search/news?blob=bitcoin%20etf%20outflows' },
                            { label: 'Crypto market analysis', url: 'https://www.coindesk.com/search?s=bitcoin%20etf%20outflows' },
                            { label: 'Stablecoin yield debate', url: 'https://www.ft.com/search?q=stablecoin%20yield' },
                            { label: 'Tax policy and crypto payments', url: 'https://www.wsj.com/search?query=bitcoin%20tax%20policy%20payments' }
                        ]
                    },
                    {
                        title: 'Gold Breakout on Safe‑Haven Demand',
                        description: 'Gold posted a strong weekly gain, reinforcing a safe‑haven bid amid macro uncertainty and ongoing geopolitical headlines. The move signals a continued preference for hedges as investors reassess downside tails.',
                        marketImpact: 'Supports precious metals and defensives; can weigh real yields and temper risk‑on equity sentiment.',
                        links: [
                            { label: 'Gold rally coverage', url: 'https://www.reuters.com/search/news?blob=gold%20prices%20safe%20haven' },
                            { label: 'Macro and rates context', url: 'https://www.ft.com/search?q=gold%20safe%20haven%20rates' },
                            { label: 'Central bank demand focus', url: 'https://www.bloomberg.com/search?query=central%20bank%20gold%20buying' },
                            { label: 'Commodities weekly recap', url: 'https://www.marketwatch.com/search?q=gold%20weekly%20performance' }
                        ]
                    },
                    {
                        title: 'Rates Sensitivity: Front‑End Still Driving Risk',
                        description: 'Treasury performance remains mixed as markets weigh the timing of future easing against sticky inflation risks. Even modest rate moves are translating into equity dispersion, especially in duration‑sensitive sectors.',
                        marketImpact: 'High‑multiple growth and rate‑sensitive sectors stay volatile; financials benefit if the curve steepens.',
                        links: [
                            { label: 'Rates outlook coverage', url: 'https://www.reuters.com/search/news?blob=treasury%20yields%20rate%20cuts%20timing' },
                            { label: 'Fed messaging and pricing gap', url: 'https://www.cmegroup.com/markets/interest-rates/cme-fedwatch-tool.html' },
                            { label: 'Front-end volatility analysis', url: 'https://www.ft.com/search?q=front%20end%20rates%20volatility' },
                            { label: 'Equity duration sensitivity', url: 'https://www.marketwatch.com/search?q=rate%20sensitive%20stocks' }
                        ]
                    },
                    {
                        title: 'Asia Divergence: Japan Strength vs. China Drift',
                        description: 'Japan equities remain resilient on a multi‑month basis while China’s CSI 300 slipped on the week, highlighting widening regional dispersion in Asia. Investors are favoring markets with clearer policy visibility and earnings momentum.',
                        marketImpact: 'Favors Japan/quality Asia exposure; keeps a cautious bias on China cyclicals and broader EM risk.',
                        links: [
                            { label: 'Japan equities momentum', url: 'https://www.reuters.com/search/news?blob=Japan%20stocks%20earnings%20momentum' },
                            { label: 'China market performance', url: 'https://www.reuters.com/search/news?blob=CSI%20300%20China%20stocks' },
                            { label: 'Asia equity divergence', url: 'https://www.ft.com/search?q=Asia%20equity%20divergence' },
                            { label: 'EM positioning notes', url: 'https://www.bloomberg.com/search?query=emerging%20markets%20positioning%20Asia' }
                        ]
                    },
                    {
                        title: 'U.S. Equities Consolidate into Earnings Setup',
                        description: 'S&P 500 and Nasdaq finished modestly lower on the week as positioning reset ahead of fresh earnings and guidance. The market is leaning on a narrow leadership group while awaiting confirmation of broader earnings breadth.',
                        marketImpact: 'Higher stock‑level dispersion; quality balance sheets and pricing power remain the preferred tilt.',
                        links: [
                            { label: 'Earnings season preview', url: 'https://www.reuters.com/search/news?blob=earnings%20season%20preview%20S%26P%20500' },
                            { label: 'Earnings breadth commentary', url: 'https://www.ft.com/search?q=earnings%20breadth%20S%26P%20500' },
                            { label: 'US equity positioning', url: 'https://www.bloomberg.com/search?query=US%20equity%20positioning' },
                            { label: 'Market leadership trends', url: 'https://www.wsj.com/search?query=market%20leadership%20narrow' }
                        ]
                    }
                ],
                '2026-04-05': [
                    {
                        title: 'Hormuz Standoff: Military Escalation and Shipping Risk',
                        description: 'U.S.–Iran hostilities and efforts to reopen the Strait of Hormuz kept energy and geopolitical risk at the centre of the tape. Downed aircraft, rescue operations, and stalled diplomacy underscored tail risk for Gulf transit, freight, and insurance costs even when headline oil prices swing on political soundbites.',
                        marketImpact: 'Energy, shipping, and defense proxies can outperform on escalation headlines; multinational earnings with Gulf exposure face guidance uncertainty.',
                        links: [
                            { label: 'Reuters: Hormuz and infrastructure strikes', url: 'https://www.reuters.com/world/middle-east/us-vows-target-more-iranian-infrastructure-nations-seek-open-hormuz-2026-04-03/' },
                            { label: 'Reuters: World eyes reopening Hormuz', url: 'https://www.reuters.com/world/asia-pacific/hopes-dim-swift-end-iran-war-after-trump-speech-oil-prices-surge-anew-2026-04-02/' }
                        ]
                    },
                    {
                        title: 'Oil Curve: Record Prompt Premium and Backwardation',
                        description: 'Near‑dated crude contracts traded at an extreme premium to deferred delivery as markets priced acute near‑term tightness alongside strike rhetoric. That shape flags physical anxiety and inventory draw fears more cleanly than a single spot print.',
                        marketImpact: 'Supports energy equities and inflation breakevens near term; pressures margins for transport‑heavy sectors and complicates the Fed’s disinflation narrative.',
                        links: [
                            { label: 'Reuters: Prompt premium after strike vows', url: 'https://www.reuters.com/business/energy/prompt-oil-prices-hit-record-premium-next-month-delivery-after-trump-vows-keep-2026-04-02/' },
                            { label: 'Reuters: Brent monthly context', url: 'https://www.reuters.com/business/energy/front-month-brent-oil-futures-extend-gains-after-record-monthly-rise-march-2026-04-01/' }
                        ]
                    },
                    {
                        title: 'Fed on Hold: Oil Shock vs. Cut Expectations',
                        description: 'Officials left policy in the mid‑3% range while warning that inflation risks could strengthen if energy feeds headline CPI. Futures had already pared 2026 easing paths, pricing fewer cuts than before the Gulf shock.',
                        marketImpact: 'Duration and long‑duration growth stay sensitive to any sustained oil‑driven inflation surprise; front‑end rates and the dollar remain macro gatekeepers for gold and EM.',
                        links: [
                            { label: 'Morningstar: Cuts repriced after oil spike', url: 'https://www.morningstar.com/economy/fed-holds-steady-oil-spike-has-2026-rate-cut-expectations-shrinking-fast' },
                            { label: 'Federal Reserve: April 2026 calendar', url: 'https://www.federalreserve.gov/newsevents/2026-04.htm' }
                        ]
                    },
                    {
                        title: 'Safe Havens: Gold Leads; Bitcoin Soft',
                        description: 'Gold led cross‑asset weekly returns as real‑rate and geopolitical hedges competed with risk appetite. Bitcoin slipped modestly, illustrating selective de‑risking rather than a uniform flight from all volatile sleeves.',
                        marketImpact: 'Precious metals and quality cash‑flow equities benefit in stress bursts; crypto remains a liquidity‑beta sleeve sized for volatility.',
                        links: [
                            { label: 'Reuters: Commodities / gold context', url: 'https://www.reuters.com/markets/commodities/' },
                            { label: 'CME FedWatch', url: 'https://www.cmegroup.com/markets/interest-rates/cme-fedwatch-tool.html' }
                        ]
                    },
                    {
                        title: 'Regional Equities: Japan Up, China and HK Lag',
                        description: 'Japan’s equity proxy outperformed on the week while Hang Seng and CSI 300 lagged, highlighting Asia dispersion under energy and trade headlines. U.S. large‑caps eked modest gains but 1M drawdowns remind investors that the tape is still macro‑heavy.',
                        marketImpact: 'Favors country selection inside Asia; U.S. allocators still anchor on quality and factor diversification rather than passive beta alone.',
                        links: [
                            { label: 'Reuters: Asia markets', url: 'https://www.reuters.com/world/asia-pacific/' },
                            { label: 'Reuters: Europe markets', url: 'https://www.reuters.com/world/europe/' }
                        ]
                    }
                ]
            };
            const catalystOverrides = weeklyCatalystOverrides[todayStr] || null;
            const perfTableOverrides = NewsletterGenerator.getWeeklyPerfTableOverrides(todayStr);
            const { filepath, filename } = await this.createPDF(
                newsletterContent,
                marketData,
                news,
                catalystOverrides,
                perfTableOverrides
            );

            console.log(`Newsletter generated successfully: ${filename}`);
            return { success: true, filepath, filename, marketData, news };

        } catch (error) {
            console.error('Error generating newsletter:', error);
            return { success: false, error: error.message };
        }
    }
}

module.exports = NewsletterGenerator;
