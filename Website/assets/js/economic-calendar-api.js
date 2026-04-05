/**
 * Economic Calendar API Integration - Frontend JavaScript
 * Dynamically updates the economic calendar with real-time data
 */
class EconomicCalendarAPI {
    constructor() {
        this.apiKeys = {
            alphaVantage: 'demo',
            fred: 'demo',
            tradingEconomics: 'demo'
        };
        this.cache = new Map();
        this.cacheTimeout = 5 * 60 * 1000; // 5 minutes
    }

    /**
     * Fetch economic data from Alpha Vantage API
     */
    async fetchAlphaVantageData() {
        try {
            const url = `https://www.alphavantage.co/query?function=FEDERAL_FUNDS_RATE&apikey=${this.apiKeys.alphaVantage}`;
            const response = await fetch(url);
            if (!response.ok) {
                throw new Error(`HTTP error! status: ${response.status}`);
            }
            const data = await response.json();
            if (data['Error Message']) {
                throw new Error(data['Error Message']);
            }
            if (data['Note']) {
                throw new Error('API call frequency limit reached');
            }
            if (data['data'] && data['data'].length > 0) {
                return {
                    source: 'Alpha Vantage',
                    fedFundsRate: data['data'][0]['value'],
                    lastUpdated: data['data'][0]['date'],
                    status: 'success'
                };
            }
        } catch (error) {
            console.error('Alpha Vantage API error:', error);
            return null;
        }
    }

    /**
     * Get upcoming economic events
     */
    getUpcomingEvents() {
        const currentDate = new Date();
        const today = new Date(currentDate.getFullYear(), currentDate.getMonth(), currentDate.getDate());

        // Curated week-ahead (GMT+8); aligned with research.html + newsletter getUpcomingEconomicEvents('2026-04-05')
        const allEvents = [
            { date: 'Mon 6th Apr', displayDate: 'Mon 6th Apr', timestamp: '2026-04-06', event: 'China — Ching Ming Festival', country: 'CN', consensus: '-', previous: '-', actual: '-', impact: 'Holiday', time: 'All day' },
            { date: 'Mon 6th Apr', displayDate: 'Mon 6th Apr', timestamp: '2026-04-06', event: 'ISM Non-Manufacturing Prices (Mar)', country: 'US', consensus: '-', previous: '63.0', actual: 'TBD', impact: 'High', time: '22:00 HKT' },
            { date: 'Mon 6th Apr', displayDate: 'Mon 6th Apr', timestamp: '2026-04-06', event: 'ISM Non-Manufacturing PMI (Mar)', country: 'US', consensus: '54.8', previous: '56.1', actual: 'TBD', impact: 'High', time: '22:00 HKT' },
            { date: 'Tue 7th Apr', displayDate: 'Tue 7th Apr', timestamp: '2026-04-07', event: 'Durable Goods Orders (MoM) (Feb) P', country: 'US', consensus: '-1.0%', previous: '0.0%', actual: 'TBD', impact: 'High', time: '20:30 HKT' },
            { date: 'Wed 8th Apr', displayDate: 'Wed 8th Apr', timestamp: '2026-04-08', event: 'Crude Oil Inventories', country: 'US', consensus: '-', previous: '5.451M', actual: 'TBD', impact: 'High', time: '22:30 HKT' },
            { date: 'Thu 9th Apr', displayDate: 'Thu 9th Apr', timestamp: '2026-04-09', event: '10-Year Note Auction', country: 'US', consensus: '-', previous: '4.217%', actual: 'TBD', impact: 'High', time: '01:00 HKT' },
            { date: 'Thu 9th Apr', displayDate: 'Thu 9th Apr', timestamp: '2026-04-09', event: 'FOMC Meeting Minutes', country: 'US', consensus: '-', previous: '-', actual: 'TBD', impact: 'High', time: '02:00 HKT' },
            { date: 'Thu 9th Apr', displayDate: 'Thu 9th Apr', timestamp: '2026-04-09', event: 'Core PCE Price Index (MoM) (Feb)', country: 'US', consensus: '0.4%', previous: '0.4%', actual: 'TBD', impact: 'High', time: '20:30 HKT' },
            { date: 'Thu 9th Apr', displayDate: 'Thu 9th Apr', timestamp: '2026-04-09', event: 'Core PCE Price Index (YoY) (Feb)', country: 'US', consensus: '3.0%', previous: '3.1%', actual: 'TBD', impact: 'High', time: '20:30 HKT' },
            { date: 'Thu 9th Apr', displayDate: 'Thu 9th Apr', timestamp: '2026-04-09', event: 'GDP (QoQ) (Q4)', country: 'US', consensus: '0.7%', previous: '0.7%', actual: 'TBD', impact: 'High', time: '20:30 HKT' },
            { date: 'Thu 9th Apr', displayDate: 'Thu 9th Apr', timestamp: '2026-04-09', event: 'Initial Jobless Claims', country: 'US', consensus: '210K', previous: '202K', actual: 'TBD', impact: 'High', time: '20:30 HKT' },
            { date: 'Fri 10th Apr', displayDate: 'Fri 10th Apr', timestamp: '2026-04-10', event: '30-Year Bond Auction', country: 'US', consensus: '-', previous: '4.871%', actual: 'TBD', impact: 'High', time: '01:00 HKT' },
            { date: 'Fri 10th Apr', displayDate: 'Fri 10th Apr', timestamp: '2026-04-10', event: 'CPI (MoM) (Mar)', country: 'US', consensus: '1.0%', previous: '0.3%', actual: 'TBD', impact: 'High', time: '20:30 HKT' },
            { date: 'Fri 10th Apr', displayDate: 'Fri 10th Apr', timestamp: '2026-04-10', event: 'Core CPI (MoM) (Mar)', country: 'US', consensus: '0.3%', previous: '0.2%', actual: 'TBD', impact: 'High', time: '20:30 HKT' },
            { date: 'Fri 10th Apr', displayDate: 'Fri 10th Apr', timestamp: '2026-04-10', event: 'CPI (YoY) (Mar)', country: 'US', consensus: '3.4%', previous: '2.4%', actual: 'TBD', impact: 'High', time: '20:30 HKT' }
        ];

        const twoWeeksFromNow = new Date(today);
        twoWeeksFromNow.setDate(today.getDate() + 14);

        const upcomingEvents = allEvents.filter(event => {
            const eventDate = new Date(event.timestamp);
            return eventDate >= today && eventDate <= twoWeeksFromNow;
        }).map(event => {
            return { ...event, date: event.displayDate };
        }).sort((a, b) => {
            const dateA = new Date(a.timestamp);
            const dateB = new Date(b.timestamp);
            if (dateA.getTime() !== dateB.getTime()) {
                return dateA.getTime() - dateB.getTime();
            }
            const parseTime = (timeStr) => {
                if (!timeStr || timeStr === '-') return 9999;
                const t = timeStr.replace(' HKT', '').trim();
                if (/all day/i.test(t)) return 0;
                if (!t.includes(':')) return 9999;
                const parts = t.split(':');
                return parseInt(parts[0], 10) * 100 + parseInt(parts[1] || 0, 10);
            };
            return parseTime(a.time) - parseTime(b.time);
        });

        return upcomingEvents;
    }

    /**
     * Get CSS class for impact level
     */
    getImpactClass(impact) {
        switch (impact) {
            case 'High':
                return 'text-danger fw-bold';
            case 'Medium':
                return 'text-warning fw-bold';
            case 'Low':
                return 'text-success';
            case 'Holiday':
                return 'text-secondary fw-bold';
            default:
                return '';
        }
    }

    /**
     * Generate HTML for economic calendar table
     */
    generateCalendarHTML(events) {
        return events.map(event => {
            const impactClass = this.getImpactClass(event.impact);
            const rowClass = event.impact === 'High' ? 'high-impact' : event.impact === 'Medium' ? 'medium-impact' : event.impact === 'Holiday' ? 'table-secondary' : '';
            // Removed console.log for production optimization
            return `<tr class="${rowClass}">
                <td class="date">${event.displayDate || event.date}</td>
                <td class="time">${event.time || '-'}</td>
                <td class="event-name">${event.event}</td>
                <td class="country">${event.country}</td>
                <td class="previous">${event.previous}</td>
                <td class="consensus">${event.consensus}</td>
                <td class="impact ${impactClass}">${event.impact}</td>
            </tr>`;
        }).join('');
    }

    /**
     * Update the economic calendar table
     */
    async updateEconomicCalendar() {
        try {
            const apiData = await this.fetchAlphaVantageData();
            const events = this.getUpcomingEvents();
            
            if (apiData) {
                events.unshift({
                    date: 'Current',
                    event: 'Federal Funds Rate (Current)',
                    country: 'US',
                    consensus: `${apiData.fedFundsRate}%`,
                    previous: 'N/A',
                    impact: 'High',
                    time: 'Current'
                });
            }

            const tbody = document.querySelector('.calendar-table tbody');
            if (tbody) {
                // Check if tbody already has static content (rows with actual data)
                const existingRows = tbody.querySelectorAll('tr');
                const hasStaticContent = existingRows.length > 0 && 
                    !tbody.innerHTML.includes('Loading') && 
                    !tbody.innerHTML.includes('will be populated dynamically');
                
                // Only overwrite if there's no static content
                if (!hasStaticContent) {
                    tbody.innerHTML = this.generateCalendarHTML(events);
                } else {
                    // Removed console.log for production optimization
                }
                
                const style = document.createElement('style');
                style.textContent = '.calendar-table tbody tr.medium-impact .event-name { font-weight: 400 !important; }';
                if (!document.getElementById('high-impact-styles')) {
                    style.id = 'high-impact-styles';
                    document.head.appendChild(style);
                }
            }

            const title = document.querySelector('#calendar-title');
            if (title) {
                const today = new Date();
                const oneWeekLater = new Date(today);
                oneWeekLater.setDate(today.getDate() + 7);
                const todayStr = today.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
                const oneWeekStr = oneWeekLater.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
                title.textContent = `Economic & Events Calendar - This Week (${todayStr} - ${oneWeekStr})`;
            }

            const updateTime = document.querySelector('#calendar-update-time');
            if (updateTime) {
                updateTime.textContent = `Updated as of ${new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })}`;
            }

            // Removed console.log for production optimization
        } catch (error) {
            console.error('Error updating economic calendar:', error);
        }
    }

    /**
     * Initialize the economic calendar
     */
    async init() {
        // Removed console.log for production optimization
        await this.updateEconomicCalendar();
        setInterval(() => {
            this.updateEconomicCalendar();
        }, 30 * 60 * 1000); // Update every 30 minutes
        console.log('Economic Calendar API initialized');
    }
}

document.addEventListener('DOMContentLoaded', () => {
    const economicCalendar = new EconomicCalendarAPI();
    economicCalendar.init();
});

if (typeof module !== 'undefined' && module.exports) {
    module.exports = EconomicCalendarAPI;
}
